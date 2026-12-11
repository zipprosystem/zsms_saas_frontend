"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isDevBypassUnavailable, throwIfTransient, type CrudResult } from "@/lib/setup/crudTypes";
import { NAV_PERMISSIONS } from "@/lib/auth/navPermissions";
import { SelectField } from "@/components/ui/Select";
import { ActionsMenu, type ActionsMenuItem } from "@/components/ui/ActionsMenu";
import { useToast } from "@/components/ui/Toast";
import { ConfirmDialog } from "@/components/setup/ConfirmDialog";
import { MoreVerticalIcon } from "@/components/icons/students/MoreVerticalIcon";
import { failureMessage, MockActingAsPicker, Notice, useMockActingAs } from "@/components/exam/examEntryShared";
import { examUsesMock, type ExamDomain } from "@/lib/exam/examApi";
import { StudentReportViewer } from "@/components/exam/results/StudentReportViewer";
import { useLiveReportSource } from "@/components/exam/reportProgression/useLiveReportSource";
import { REPORT_PROGRESSION_HREF, reportProgressionClassHref } from "@/components/exam/examTabsConfig";
import {
  filterByPublishStatus,
  getArmProgression,
  getFileDownloadUrl,
  getClassProgression,
  invalidateReportProgression,
  liveProgressionQueryKeys,
  livePdfFileId,
  publishAllLive,
  rpProgressLive,
  rpPublishLive,
  runLiveProgressionAction,
  isProgressionPoint,
  isPublishStatusFilter,
  PUBLISH_STATUS_FILTERS,
  publishedPdfUrl,
  reportProgressionQueryKeys,
  runProgressionAction,
  variantOfPoint,
  type LiveActionOutcome,
  type PublishAllOutcome,
  type ProgressionAction,
  type ProgressionActivity,
  type ProgressionPoint,
  type ProgressionStudent,
  type PublishStatusFilter,
} from "@/lib/exam/reportProgression/reportProgressionApi";
import { PointSelect, ProgressionBar, SearchBox, useCanSee, useMissingLabel } from "@/components/exam/reportProgression/progressionShared";

const TH = "px-3 py-3 text-left text-xs font-semibold text-text-secondary align-middle";
const TD = "px-3 py-3 align-middle";
/** How many incomplete reports the publish warning lists before "+N more". */
const WARNING_LIST_MAX = 8;

/** all = live Publish All with nothing ticked: the whole arm via publish-all. */
type PendingPublish = { rows: ProgressionStudent[]; incomplete: ProgressionStudent[]; all: boolean };

type ActionInput = { action: ProgressionAction; rows: ProgressionStudent[]; all: boolean };

/** What one action came back with: the mock batch, a live per-student loop, or live publish-all. */
type ActionRun =
  | { kind: "mock"; result: CrudResult<ProgressionStudent[]> }
  | { kind: "live"; outcome: LiveActionOutcome }
  | { kind: "all"; result: CrudResult<PublishAllOutcome> };

type ActionFailure = { student_id: string; name: string; reason: string };

/**
 * Report Progression › one class (Figma 2499:355150): every student of the
 * class (all arms in scope) for the term + point, with their derived
 * Progression %, latest activity and publish Time Stamp. Publish / Stamp
 * act on the ticked students, or on the whole list when none is ticked;
 * publishing is never blocked by completeness — under 100 % the user sees
 * what's unpopulated first and confirms. URL: ?term&point&status&q.
 *
 * LIVE (EXAM_LIVE.rpProgress): ONE ARM per view (?year&arm&term&point —
 * term = the arm's class term), never a class-wide merge; read-only rows
 * from GET erp/report-progression/:arm/students, published / unpublished
 * filtered here. An action shows only when its own flag talks to the same
 * backend as the rows (rpPublish, rpStudentEntry, rpViewer, rpSend) — a
 * live row is never handed to a mock action.
 *
 * LIVE PUBLISH (EXAM_LIVE.rpPublish): per report card, one student at a
 * time (generate first when a row has no card); Publish All with nothing
 * ticked = publish-all for the arm. Failures are listed per student.
 * View PDF opens the backend-rendered file (view_pdf) — never the
 * on-screen viewer.
 */
export function ClassProgressionScreen({ classId }: { classId: string }) {
  const t = useTranslations();
  const k = (key: string, values?: Record<string, string | number>) => t(`exam.reportProgression.${key}`, values);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const missingLabel = useMissingLabel();
  const [actingAs, setActingAs] = useMockActingAs();

  const canView = useCanSee(NAV_PERMISSIONS.examReportProgression);
  const canPublish = useCanSee(NAV_PERMISSIONS.examReportProgressionPublish);
  const canStamp = useCanSee(NAV_PERMISSIONS.examReportProgressionStamp);
  const canSend = useCanSee(NAV_PERMISSIONS.examReportProgressionSend);

  const term = searchParams.get("term") ?? "";
  const pointParam = searchParams.get("point");
  const point: ProgressionPoint = isProgressionPoint(pointParam) ? pointParam : "ca";
  const statusParam = searchParams.get("status");
  const status: PublishStatusFilter = isPublishStatusFilter(statusParam) ? statusParam : "all";
  const search = searchParams.get("q") ?? "";
  const live = rpProgressLive();
  const year = searchParams.get("year") ?? "";
  const armParam = searchParams.get("arm") ?? "";

  // An action appears only when its flag is on the same backend as the rows (all mock -> all shown, as before).
  const wired = (domain: ExamDomain) => examUsesMock(domain) === examUsesMock("rpProgress");
  const publishWired = wired("rpPublish");
  const viewerWired = wired("rpViewer");
  const sendWired = wired("rpSend");

  const navigate = (patch: Record<string, string>, basePath = pathname) => {
    const next = new URLSearchParams(searchParams.toString());
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    const query = next.toString();
    router.replace(query ? `${basePath}?${query}` : basePath, { scroll: false });
  };

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [report, setReport] = useState<{ student: { id: string; name: string } | null; row: ProgressionStudent | null; open: boolean }>({ student: null, row: null, open: false });
  const [pendingPublish, setPendingPublish] = useState<PendingPublish | null>(null);
  /** Live: the students the last action didn't go through for (kept until the next action / scope change). */
  const [failures, setFailures] = useState<ActionFailure[]>([]);
  /** Live: how far a per-student loop has got (null = publish-all, or nothing running). */
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [pdfOpening, setPdfOpening] = useState<string | null>(null);
  const publishLive = live && rpPublishLive();

  useEffect(() => {
    setSelected(new Set());
    setFailures([]);
  }, [classId, armParam, term, point, status, actingAs]);

  const query = useQuery({
    queryKey: live ? liveProgressionQueryKeys.arm(year, armParam, term, point) : [...reportProgressionQueryKeys.classView(classId, term, point, status), actingAs],
    queryFn: () => (live ? getArmProgression(year, armParam, term, point) : getClassProgression(classId, term, point, status)).then(throwIfTransient),
    enabled: canView && (!live || !!armParam),
  });
  const data = query.data?.ok ? query.data.data : null;
  const termId = data?.term_id ?? term;
  // Live has no status filter on the API: applied here. The mock filters server-side.
  const items = useMemo(() => (live && data ? filterByPublishStatus(data.items, status) : (data?.items ?? [])), [live, data, status]);
  // Live View Report: the read-only preview (GET erp/report-cards/preview); undefined on the mock.
  const reportSource = useLiveReportSource(live ? data : null, report.row, point);
  const title = data?.arm ? t("exam.viewResults.armName", { class: data.arm.class_name, arm: data.arm.arm_name }) : (data?.class_name ?? "…");

  const needle = search.trim().toLowerCase();
  const rows = useMemo(
    () =>
      items
        .map((row, index) => ({ row, serial: index + 1 }))
        .filter(({ row }) => !needle || [row.student_name, row.admission_no, row.arm_name].some((text) => text.toLowerCase().includes(needle))),
    [items, needle],
  );

  /** A failure's reason as the user reads it (the backend's own message when it sent one). */
  const reasonOf = (result: CrudResult<unknown>) =>
    !result.ok && (result.kind === "network" || (result.kind === "server" && !result.message))
      ? k("toast.failed")
      : !result.ok && result.kind === "conflict" && !result.message
        ? k("live.noCard")
        : (failureMessage(result, t) ?? k("toast.failed"));

  const mutation = useMutation({
    mutationFn: async ({ action, rows: targets, all }: ActionInput): Promise<ActionRun> => {
      if (!publishLive) {
        return { kind: "mock", result: await runProgressionAction(action, { term_id: termId, point, student_ids: targets.map((row) => row.student_id) }) };
      }
      const scope = { class_arm_id: data?.arm?.class_arm_id ?? armParam, term_id: termId, point };
      if (all) return { kind: "all", result: await publishAllLive(scope) };
      setProgress({ done: 0, total: targets.length });
      const outcome = await runLiveProgressionAction(action, targets, scope, (done) => setProgress({ done, total: targets.length }));
      return { kind: "live", outcome };
    },
    onMutate: () => {
      setFailures([]);
      // Live runs render a PDF per student: close the confirm so the progress line shows.
      if (publishLive) setPendingPublish(null);
    },
    onSuccess: (run, { action, rows: targets }) => {
      if (run.kind === "mock") {
        if (!run.result.ok) {
          showToast(failureMessage(run.result, t) ?? k("toast.failed"), "error");
          return;
        }
        showToast(k(`toast.${action}`, { count: targets.length }));
        setSelected(new Set());
        setPendingPublish(null);
        invalidateReportProgression(queryClient);
        return;
      }
      if (run.kind === "all") {
        if (!run.result.ok) {
          showToast(reasonOf(run.result), "error");
          return;
        }
        const { published, already_published, errors } = run.result.data;
        setFailures(errors.map((error) => ({ student_id: error.student_id, name: error.name, reason: error.message || k("toast.failed") })));
        showToast(k("live.publishAllDone", { published, already: already_published }), errors.length > 0 ? "error" : "success");
      } else {
        const { done, failed } = run.outcome;
        setFailures(failed.map((item) => ({ student_id: item.student_id, name: item.name, reason: reasonOf(item.result) })));
        if (done.length > 0) showToast(k(`toast.${action}`, { count: done.length }));
        if (failed.length > 0) showToast(k("live.partialToast", { count: failed.length }), "error");
        // Keep the students that didn't go through ticked, so a retry is one click.
        setSelected(new Set(failed.map((item) => item.student_id)));
      }
      invalidateReportProgression(queryClient);
    },
    onError: () => showToast(k("toast.failed"), "error"),
    onSettled: () => setProgress(null),
  });

  const backHref = live
    ? `${REPORT_PROGRESSION_HREF}?${new URLSearchParams({ year: data?.academic_year_id ?? year, term: data?.slot ?? "", point, class: data?.class_id ?? classId })}`
    : `${REPORT_PROGRESSION_HREF}?${new URLSearchParams({ term: termId, point })}`;
  const back = (
    <Link href={backHref} className="inline-flex w-fit items-center gap-1 text-sm font-medium text-accent hover:underline">
      <span aria-hidden>←</span> {k("class.back")}
    </Link>
  );

  if (!canView) return <Notice tone="warning">{k("noAccess")}</Notice>;
  if (live && !armParam) {
    return (
      <div className="flex min-w-0 flex-col gap-5">
        {back}
        <Notice>{k("live.chooseArm")}</Notice>
      </div>
    );
  }

  const run = (action: ProgressionAction, targets: ProgressionStudent[], all = false) => {
    if (targets.length > 0) mutation.mutate({ action, rows: targets, all });
  };

  /** Bulk always confirms; a single complete report publishes straight away. */
  const requestPublish = (targets: ProgressionStudent[], bulk: boolean) => {
    if (targets.length === 0) return;
    const incomplete = targets.filter((row) => row.progression_percent < 100);
    if (!bulk && incomplete.length === 0) run("publish", targets);
    // Live, nothing ticked: Publish All = the arm's publish-all.
    else setPendingPublish({ rows: targets, incomplete, all: publishLive && bulk && ticked.length === 0 });
  };

  const openReport = (row: ProgressionStudent) => setReport({ student: { id: row.student_id, name: row.student_name }, row, open: true });
  /** Mock: the mock's pdf_url, else the on-screen report as the stand-in. */
  const viewPdf = (row: ProgressionStudent) => {
    const url = publishedPdfUrl(row);
    if (url) window.open(url, "_blank", "noopener,noreferrer");
    else openReport(row);
  };
  /**
   * Live: the rendered file's signed URL. The tab opens inside the click
   * (a window opened after the await would be popup-blocked), then goes to
   * the URL. No on-screen fallback — a failure is reported as is.
   */
  const viewLivePdf = async (row: ProgressionStudent) => {
    const fileId = livePdfFileId(row);
    if (!fileId) return;
    const tab = window.open("", "_blank");
    setPdfOpening(row.student_id);
    // inline: the PDF opens in the tab instead of downloading (Download below keeps attachment).
    const result = await getFileDownloadUrl(fileId, "inline");
    setPdfOpening(null);
    if (!result.ok) {
      tab?.close();
      showToast(k("live.pdfFailed", { name: row.student_name, reason: reasonOf(result) }), "error");
      return;
    }
    if (tab) {
      tab.opener = null;
      tab.location.href = result.data;
    } else {
      window.open(result.data, "_blank", "noopener,noreferrer");
    }
  };
  /** Live: the same file as an attachment (the backend's default) — the browser downloads it; this page stays. */
  const downloadLivePdf = async (row: ProgressionStudent) => {
    const fileId = livePdfFileId(row);
    if (!fileId) return;
    setPdfOpening(row.student_id);
    const result = await getFileDownloadUrl(fileId, "attachment");
    setPdfOpening(null);
    if (!result.ok) {
      showToast(k("live.pdfDownloadFailed", { name: row.student_name, reason: reasonOf(result) }), "error");
      return;
    }
    const link = document.createElement("a");
    link.href = result.data;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  };
  /** Download is live only (the mock's pdf_url is a stand-in, not a stored file). */
  const downloadHandler = (row: ProgressionStudent): (() => void) | null => {
    if (!publishWired || !publishLive || !livePdfFileId(row)) return null;
    return () => {
      if (pdfOpening !== row.student_id) void downloadLivePdf(row);
    };
  };
  const pdfHandler = (row: ProgressionStudent): (() => void) | null => {
    if (!publishWired) return null;
    if (!publishLive) return () => viewPdf(row);
    // view_pdf false (unpublished, or no rendered file) = no link at all.
    if (!livePdfFileId(row)) return null;
    return () => {
      if (pdfOpening !== row.student_id) void viewLivePdf(row);
    };
  };

  const visibleRows = rows.map(({ row }) => row);
  const ticked = visibleRows.filter((row) => selected.has(row.student_id));
  // Report management only ever targets rows the caller manages (subject-scoped rows are view-only).
  const targets = (ticked.length > 0 ? ticked : items).filter((row) => row.can_manage);
  const selectable = publishWired;
  // View Details on live is General only this stage (British entry comes later): hidden on a British arm.
  const entryWired = wired("rpStudentEntry") && !(live && data?.assessment_mode === "grade_based");
  // View Report on live reads the General report payload this stage (British arms wait for academicReport).
  const reportWired = viewerWired && !(live && data?.assessment_mode === "grade_based");
  const hasRowActions = entryWired || reportWired || publishWired;
  const showArmColumn = !live;
  const publishTargets = targets.filter((row) => !row.published);
  const stampTargets = targets.filter((row) => !row.stamped);
  const allTicked = visibleRows.length > 0 && ticked.length === visibleRows.length;

  const sendHref = `${reportProgressionClassHref(classId)}/send?${new URLSearchParams({ term: termId, point })}`;
  const studentHref = (row: ProgressionStudent) => {
    // Live: the entry walks this arm's list, so it carries the year, arm and status too.
    const query = live ? new URLSearchParams({ year: data?.academic_year_id ?? year, arm: armParam, term: termId, point }) : new URLSearchParams({ term: termId, point });
    if (live && status !== "all") query.set("status", status);
    return `${reportProgressionClassHref(classId)}/students/${encodeURIComponent(row.student_id)}?${query}`;
  };

  let body;
  if (query.isPending) {
    body = <Notice>{t("exam.marks.loading")}</Notice>;
  } else if (!data) {
    body = (
      <Notice tone={isDevBypassUnavailable(query.data) ? "warning" : "error"}>
        {failureMessage(query.data, t) ?? t("setup.dataTable.errors.loadFailed")}
      </Notice>
    );
  } else if (items.length === 0) {
    body = <Notice>{status === "all" ? k("class.empty.noStudents") : k("class.empty.noStatus")}</Notice>;
  } else if (rows.length === 0) {
    body = <Notice>{k("class.empty.noMatch")}</Notice>;
  } else {
    body = (
      <div className="overflow-x-auto rounded-xl border border-border bg-surface">
        <table className="w-full min-w-max border-collapse text-sm">
          <caption className="sr-only">{k("class.caption", { class: title })}</caption>
          <thead className="bg-brand-tint">
            <tr>
              {selectable ? (
                <th className={`${TH} w-10`}>
                  <input
                    type="checkbox"
                    checked={allTicked}
                    onChange={(event) => setSelected(event.target.checked ? new Set(visibleRows.map((row) => row.student_id)) : new Set())}
                    aria-label={k("class.selectAll")}
                    className="h-4 w-4 accent-accent"
                  />
                </th>
              ) : null}
              <th className={TH}>{k("columns.sn")}</th>
              <th className={TH}>{k("columns.students", { count: rows.length })}</th>
              {showArmColumn ? <th className={TH}>{k("columns.arm")}</th> : null}
              <th className={`${TH} min-w-[220px]`}>{k("columns.progression")}</th>
              <th className={TH}>{k("columns.latestActivity")}</th>
              <th className={TH}>{k("columns.timeStamp")}</th>
              {hasRowActions ? <th className={`${TH} text-right`}>{k("columns.actions")}</th> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ row, serial }) => {
              const menuItems: ActionsMenuItem[] = [
                ...(entryWired ? [{ key: "details", label: k("menu.viewDetails"), onClick: () => router.push(studentHref(row)) }] : []),
                ...(reportWired ? [{ key: "report", label: k("menu.viewReport"), onClick: () => openReport(row) }] : []),
                ...(publishWired && canPublish && row.can_manage
                  ? [
                      row.published
                        ? { key: "unpublish", label: k("menu.unpublish"), onClick: () => run("unpublish", [row]) }
                        : { key: "publish", label: k("menu.publish"), onClick: () => requestPublish([row], false) },
                    ]
                  : []),
                ...(publishWired && canStamp && row.can_manage
                  ? [{ key: "stamp", label: row.stamped ? k("menu.stamped") : k("menu.stamp"), disabled: !!row.stamped, onClick: () => run("stamp", [row]) }]
                  : []),
              ];
              return (
                <tr key={row.student_id} className="border-t border-border">
                  {selectable ? (
                    <td className={TD}>
                      <input
                        type="checkbox"
                        checked={selected.has(row.student_id)}
                        onChange={(event) =>
                          setSelected((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.add(row.student_id);
                            else next.delete(row.student_id);
                            return next;
                          })
                        }
                        aria-label={k("class.selectRow", { name: row.student_name })}
                        className="h-4 w-4 accent-accent"
                      />
                    </td>
                  ) : null}
                  <td className={`${TD} text-text-secondary`}>{serial}</td>
                  <td className={TD}>
                    <span className="flex items-center gap-2.5">
                      <Avatar row={row} />
                      <span className="flex min-w-0 flex-col">
                        <span className="font-medium text-text-primary">{row.student_name}</span>
                        <span className="text-xs text-text-muted">{row.admission_no}</span>
                      </span>
                    </span>
                  </td>
                  {showArmColumn ? <td className={`${TD} text-text-secondary`}>{row.arm_name}</td> : null}
                  <td className={TD}>
                    <ProgressionBar percent={row.progression_percent} label={k("class.progressionOf", { name: row.student_name })} />
                  </td>
                  <td className={TD}>
                    <ActivityCell activity={row.latest_activity} />
                  </td>
                  <td className={TD}>
                    <TimeStampCell row={row} onViewPdf={pdfHandler(row)} onDownloadPdf={downloadHandler(row)} />
                  </td>
                  {hasRowActions ? (
                    <td className={`${TD} text-right`}>
                      <ActionsMenu
                        menuLabel={k("class.rowActions", { name: row.student_name })}
                        items={menuItems}
                        trigger={({ isOpen, toggle }) => (
                          <button
                            type="button"
                            onClick={toggle}
                            aria-haspopup="menu"
                            aria-expanded={isOpen}
                            aria-label={k("class.rowActions", { name: row.student_name })}
                            className="ml-auto flex h-8 w-8 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-background hover:text-text-primary focus:outline-none focus:ring-2 focus:ring-accent"
                          >
                            <MoreVerticalIcon className="h-4 w-4" />
                          </button>
                        )}
                      />
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  const shown = pendingPublish?.incomplete.slice(0, WARNING_LIST_MAX) ?? [];
  const hidden = (pendingPublish?.incomplete.length ?? 0) - shown.length;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {back}
      <div className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold text-text-primary sm:text-2xl">{k("class.title", { class: title })}</h2>
        {data ? <p className="text-sm text-text-secondary">{k("class.subtitle", { term: data.term_name, point: k(`points.${point}`) })}</p> : null}
      </div>

      <MockActingAsPicker domain="rpProgress" value={actingAs} onChange={setActingAs} />

      {data?.subject_scoped ? <Notice>{data.can_manage ? k("class.mixedScope") : k("class.subjectScope")}</Notice> : null}

      {live && !publishWired ? <Notice>{k("live.readOnly")}</Notice> : null}

      {data?.can_manage && (((canPublish || canStamp) && publishWired) || (canSend && sendWired)) ? (
        <div className="flex flex-col gap-2 border-b border-border pb-4 sm:flex-row sm:flex-wrap sm:justify-end">
          {canPublish && publishWired ? (
            <button
              type="button"
              disabled={mutation.isPending || publishTargets.length === 0}
              onClick={() => requestPublish(publishTargets, true)}
              className="flex h-10 items-center justify-center rounded-md bg-accent px-4 text-sm text-on-accent transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {ticked.length > 0 ? k("actions.publishSelected", { count: publishTargets.length }) : k("actions.publishAll")}
            </button>
          ) : null}
          {canStamp && publishWired ? (
            <button
              type="button"
              disabled={mutation.isPending || stampTargets.length === 0}
              onClick={() => run("stamp", stampTargets)}
              className="flex h-10 items-center justify-center rounded-md bg-text-primary px-4 text-sm text-surface transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {ticked.length > 0 ? k("actions.stampSelected", { count: stampTargets.length }) : k("actions.stamp")}
            </button>
          ) : null}
          {canSend && sendWired ? (
            <Link
              href={sendHref}
              className="flex h-10 items-center justify-center rounded-md border border-border bg-surface px-4 text-sm text-text-primary transition-colors hover:bg-background"
            >
              {k("actions.send")}
            </Link>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4">
        <SearchBox id="class-progression-search" value={search} onChange={(value) => navigate({ q: value })} placeholder={k("filters.searchStudent")} />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {live ? (
            <SelectField
              id="class-progression-arm"
              label={k("live.armFilter")}
              value={armParam}
              disabled={!data}
              onChange={(event) => {
                const next = data?.arms?.find((item) => item.class_arm_id === event.target.value);
                // Same term slot: the arm view maps this class term to the new arm's own class term.
                if (next) navigate({ q: "", arm: next.class_arm_id }, reportProgressionClassHref(next.class_id));
              }}
            >
              {(data?.arms ?? [{ class_arm_id: armParam, class_name: "…", arm_name: "" }]).map((item) => (
                <option key={item.class_arm_id} value={item.class_arm_id}>
                  {t("exam.viewResults.armName", { class: item.class_name, arm: item.arm_name })}
                </option>
              ))}
            </SelectField>
          ) : (
            <SelectField
              id="class-progression-class"
              label={t("exam.marks.filters.class")}
              value={classId}
              disabled={!data}
              onChange={(event) => navigate({ q: "" }, reportProgressionClassHref(event.target.value))}
            >
              {(data?.classes ?? [{ id: classId, name: "…" }]).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </SelectField>
          )}
          <SelectField id="class-progression-term" label={t("exam.marks.filters.term")} value={termId} disabled={!data} onChange={(event) => navigate({ term: event.target.value })}>
            {(data?.terms ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </SelectField>
          <PointSelect id="class-progression-point" value={point} onChange={(value) => navigate({ point: value })} />
          <SelectField id="class-progression-status" label={k("filters.status")} value={status} onChange={(event) => navigate({ status: event.target.value === "all" ? "" : event.target.value })}>
            {PUBLISH_STATUS_FILTERS.map((value) => (
              <option key={value} value={value}>
                {k(`status.${value}`)}
              </option>
            ))}
          </SelectField>
        </div>
      </div>

      {mutation.isPending && publishLive ? (
        <div role="status" aria-live="polite">
          <Notice>{progress ? k("live.progress", { done: progress.done, total: progress.total }) : k("live.progressAll")}</Notice>
        </div>
      ) : null}

      {failures.length > 0 ? (
        <div role="alert" className="flex flex-col gap-2 rounded-xl border border-error px-5 py-4 text-sm text-error">
          <p className="font-medium">{k("live.failedTitle", { count: failures.length })}</p>
          <ul className="flex list-disc flex-col gap-1 pl-5">
            {failures.map((item) => (
              <li key={item.student_id || item.name}>{k("live.failedItem", { name: item.name, reason: item.reason })}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-col gap-3">{body}</div>

      <ConfirmDialog
        isOpen={!!pendingPublish}
        title={pendingPublish?.incomplete.length ? k("warning.title") : k("warning.confirmTitle")}
        message={
          pendingPublish?.incomplete.length
            ? pendingPublish.rows.length === 1
              ? k("warning.introOne")
              : k("warning.intro", { count: pendingPublish.incomplete.length, total: pendingPublish.rows.length })
            : k("warning.confirmBody", { count: pendingPublish?.rows.length ?? 0 })
        }
        confirmLabel={pendingPublish?.incomplete.length ? k("warning.publishAnyway") : k("warning.publish")}
        isConfirming={mutation.isPending}
        onCancel={() => setPendingPublish(null)}
        onConfirm={() => pendingPublish && run("publish", pendingPublish.rows, pendingPublish.all)}
      >
        {shown.length > 0 ? (
          <ul className="flex max-h-64 flex-col gap-2 overflow-y-auto rounded-md border border-border p-3 text-sm">
            {shown.map((row) => (
              <li key={row.student_id} className="flex flex-col gap-0.5">
                <span className="font-medium text-text-primary">{k("warning.studentLine", { name: row.student_name, percent: row.progression_percent })}</span>
                <span className="text-xs text-text-secondary">{row.missing.map(missingLabel).join(" · ")}</span>
              </li>
            ))}
            {hidden > 0 ? <li className="text-xs text-text-muted">{k("warning.more", { count: hidden })}</li> : null}
          </ul>
        ) : null}
      </ConfirmDialog>

      <StudentReportViewer
        student={report.student}
        termId={termId}
        isOpen={report.open}
        defaultVariant={variantOfPoint(point)}
        domain="rpViewer"
        source={reportSource}
        onClose={() => setReport((current) => ({ ...current, open: false }))}
      />
    </div>
  );
}

function Avatar({ row }: { row: ProgressionStudent }) {
  if (row.photo_url) {
    // eslint-disable-next-line @next/next/no-img-element -- a data URL / signed photo URL, not an optimizable static asset
    return <img src={row.photo_url} alt="" className="h-9 w-9 shrink-0 rounded-full object-cover" />;
  }
  const initials = row.student_name
    .split(" ")
    .map((part) => part.charAt(0))
    .join("")
    .slice(0, 2);
  return (
    <span aria-hidden className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-tint text-xs font-semibold text-accent">
      {initials}
    </span>
  );
}

function ActivityCell({ activity }: { activity: ProgressionActivity | null }) {
  const t = useTranslations("exam.reportProgression.activity");
  const format = useFormatter();
  if (!activity) return <span className="text-text-muted">{t("none")}</span>;
  const by = activity.by ? (activity.by.name ?? t("byAdmin")) : null;
  return (
    <span className="flex flex-col whitespace-nowrap">
      <span className="text-text-primary">
        {format.dateTime(new Date(activity.at), { dateStyle: "medium" })}
        {activity.kind ? ` · ${t(`kinds.${activity.kind}`)}` : null}
      </span>
      {by ? <span className="text-xs text-text-muted">{by}</span> : null}
    </span>
  );
}

/** Published / Unpublished · Stamped · View PDF (published only), in that order. */
/** onViewPdf null = no View PDF (not wired, or live with no viewable PDF: view_pdf false). onDownloadPdf null = no Download (mock, or no PDF). */
function TimeStampCell({ row, onViewPdf, onDownloadPdf }: { row: ProgressionStudent; onViewPdf: (() => void) | null; onDownloadPdf: (() => void) | null }) {
  const t = useTranslations("exam.reportProgression");
  const format = useFormatter();
  return (
    <span className="flex flex-col gap-1 whitespace-nowrap">
      {row.published ? (
        <span className="text-text-primary">{format.dateTime(new Date(row.published.at), { dateStyle: "medium", timeStyle: "short" })}</span>
      ) : (
        <span className="text-text-muted">—</span>
      )}
      <span className="flex items-center gap-1">
        {row.published ? <Pill tone="success">{t("status.published")}</Pill> : <Pill tone="muted">{t("status.unpublished")}</Pill>}
        {row.stamped ? <Pill tone="accent">{t("badge.stamped")}</Pill> : null}
        {row.published && onViewPdf ? (
          <button
            type="button"
            onClick={onViewPdf}
            aria-label={t("class.viewPdfOf", { name: row.student_name })}
            className="ml-1 rounded text-xs font-medium text-accent hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {t("menu.viewPdf")}
          </button>
        ) : null}
        {row.published && onDownloadPdf ? (
          <button
            type="button"
            onClick={onDownloadPdf}
            aria-label={t("class.downloadPdfOf", { name: row.student_name })}
            className="ml-1 rounded text-xs font-medium text-accent hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {t("menu.downloadPdf")}
          </button>
        ) : null}
      </span>
    </span>
  );
}

const PILL_CLASSES = {
  success: "bg-category-green-tint text-success",
  accent: "bg-brand-tint text-accent",
  muted: "border border-dashed border-border text-text-muted",
} as const;

function Pill({ tone, children }: { tone: keyof typeof PILL_CLASSES; children: string }) {
  return (
    <span className={`inline-flex w-fit items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${PILL_CLASSES[tone]}`}>{children}</span>
  );
}
