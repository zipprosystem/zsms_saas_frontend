"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SelectField } from "@/components/ui/Select";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { STRUCTURAL_STALE_TIME_MS } from "@/lib/queryClient";
import { throwIfTransient, type CrudResult } from "@/lib/setup/crudTypes";
import { NAV_PERMISSIONS } from "@/lib/auth/navPermissions";
import { schoolTypesService } from "@/lib/setup/academicStructure/schoolTypesApi";
import { resultTemplatesService } from "@/lib/setup/assessmentConfiguration/resultTemplatesApi";
import { getLiveStudentMarks, listExams, saveLiveStudentSubjectMarks, studentMarksQueryKey, type LiveStudentMarks } from "@/lib/exam/examApi";
import type { StudentSubjectMarkInput } from "@/lib/exam/examTypes";
import { resultsQueryKeys } from "@/lib/exam/resultsApi";
import { reportQueryKeys } from "@/lib/exam/report/reportPayload";
import {
  filterByPublishStatus,
  getArmProgression,
  invalidateReportProgression,
  isProgressionPoint,
  isPublishStatusFilter,
  liveProgressionQueryKeys,
  variantOfPoint,
  type ProgressionPoint,
  type PublishStatusFilter,
} from "@/lib/exam/reportProgression/reportProgressionApi";
import {
  getLiveRemarks,
  getLiveStudentDetail,
  LIVE_COMMENT_TYPES,
  liveCommentSlots,
  liveStudentEntryQueryKeys,
  saveLiveAttendance,
  saveLiveRemark,
  type LiveCommentType,
  type LiveStudentDetail,
} from "@/lib/exam/reportProgression/liveStudentEntryApi";
import { examOptionLabel, failureMessage, InfoItem, Notice, useUnsavedGuard } from "@/components/exam/examEntryShared";
import { reportProgressionClassHref } from "@/components/exam/examTabsConfig";
import { PointSelect, ProgressionBar, StudentAvatar, useCanSee, useMissingLabel } from "@/components/exam/reportProgression/progressionShared";
import { useStudentMarksEntry } from "@/components/exam/reportProgression/useStudentMarksEntry";
import { AttendanceBox, CommentField } from "@/components/exam/reportProgression/reportFieldInputs";
import { AnalyzeWithAiButton } from "@/components/exam/broadsheet/broadsheetShared";
import { StudentTraitsModal } from "@/components/exam/reportProgression/StudentTraitsModal";
import { StudentReportViewer } from "@/components/exam/results/StudentReportViewer";
import { useLiveReportSource } from "@/components/exam/reportProgression/useLiveReportSource";
import { ConfirmDialog } from "@/components/setup/ConfirmDialog";
import { liveReportPreviewEnabled } from "@/lib/exam/reportProgression/liveReportPreviewApi";
import { studentTraitsLive, type StudentTraitKind } from "@/lib/exam/reportProgression/studentTraitsApi";

/** One saved / failed item of the last save (a subject, a comment or attendance). */
type SaveOutcome = { saved: string[]; failed: Array<{ label: string; reason: string }> };

/** "" = nothing entered; otherwise a whole number 0..total. NaN = invalid (an empty box can't be saved: the API has no "clear"). */
function parsePresent(text: string, total: number): number {
  const trimmed = text.trim();
  if (!trimmed) return Number.NaN;
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= 0 && value <= total ? value : Number.NaN;
}

/**
 * Report Progression › View Details on the deployed backend
 * (EXAM_LIVE.rpStudentEntry) — GENERAL only; a British arm gets a notice.
 * One student × one ARM × the class term × the point's exam:
 *   - marks: the student-wise pivot (examApi getLiveStudentMarks) in the
 *     same grid / drafts as the mock; Save sends ONE subject-wise PUT per
 *     changed subject, so it can partly fail — each subject reports its
 *     own outcome and the ones that failed stay on screen as unsaved;
 *   - comments: the template's General slots, one term-remark PUT each;
 *   - attendance: the present count, PUT erp/results/attendance (per term);
 *   - progression %: the backend's, display-only;
 *   - traits (EXAM_LIVE.rpTraits): Psychomotor / Affective buttons at the
 *     EXAM point (General arms only — the whole screen is), each opening
 *     StudentTraitsModal composed from the class's School Type skills, the
 *     General Progress Grades and the saved /traits rows; one PUT per skill.
 * No frontend write gates: the API's 403 says no. Publish / stamp / PDF
 * (rpPublish) and View Report (rpViewer) are not shown here.
 * URL: ?year&arm&term (class term)&point&status&exam. Prev / Next and the
 * student search walk the arm's list (the arm view's query, status applied).
 */
export function LiveStudentEntryScreen({ classId, studentId }: { classId: string; studentId: string }) {
  const t = useTranslations();
  const k = (key: string, values?: Record<string, string | number>) => t(`exam.reportProgression.entry.${key}`, values);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const missingLabel = useMissingLabel();
  const canView = useCanSee(NAV_PERMISSIONS.examReportProgression);

  const year = searchParams.get("year") ?? "";
  const armParam = searchParams.get("arm") ?? "";
  const term = searchParams.get("term") ?? "";
  const pointParam = searchParams.get("point");
  const point: ProgressionPoint = isProgressionPoint(pointParam) ? pointParam : "ca";
  const statusParam = searchParams.get("status");
  const status: PublishStatusFilter = isPublishStatusFilter(statusParam) ? statusParam : "all";
  const examParam = searchParams.get("exam") ?? "";

  // --- The arm (same query + cache as the arm view) ------------------------------
  const armQuery = useQuery({
    queryKey: liveProgressionQueryKeys.arm(year, armParam, term, point),
    queryFn: () => getArmProgression(year, armParam, term, point).then(throwIfTransient),
    enabled: canView && !!armParam,
  });
  const armData = armQuery.data?.ok ? armQuery.data.data : null;
  const arm = armData?.arm ?? null;
  const termId = armData?.term_id ?? "";
  const british = arm?.assessment_mode === "grade_based";

  // --- The point's exams ------------------------------------------------------------
  const examsQuery = useQuery({
    queryKey: [...liveStudentEntryQueryKeys.all, "exams", armData?.academic_year_id ?? "", termId, arm?.class_id ?? ""],
    queryFn: () => listExams(armData?.academic_year_id ?? "", termId, arm?.class_id ?? "", "rpStudentEntry").then(throwIfTransient),
    enabled: !!arm && !british,
    staleTime: STRUCTURAL_STALE_TIME_MS,
  });
  const exams = useMemo(() => (examsQuery.data?.ok ? examsQuery.data.data.filter((exam) => exam.category === point) : []), [examsQuery.data, point]);
  const exam = exams.find((item) => item.id === examParam) ?? exams[0] ?? null;
  const examId = exam?.id ?? "";

  // --- Marks ---------------------------------------------------------------------------
  const sheetKey = studentMarksQueryKey(examId, studentId);
  const sheetQuery = useQuery({
    queryKey: sheetKey,
    queryFn: async (): Promise<CrudResult<LiveStudentMarks>> => (exam && arm ? throwIfTransient(await getLiveStudentMarks(exam, arm.class_id, studentId, termId)) : { ok: false, kind: "server" }),
    enabled: !!exam && !!arm && !british,
    // A background refetch must never wipe unsaved typing.
    refetchOnWindowFocus: false,
  });
  const live = sheetQuery.data?.ok ? sheetQuery.data.data : null;
  const sheet = live?.sheet ?? null;
  const marks = useStudentMarksEntry(sheet?.assessment_mode === "component_based" ? sheet : null, null);
  const sheetBritish = sheet?.assessment_mode === "grade_based";

  // --- Progression (display-only) + attendance -------------------------------------------
  const detailQuery = useQuery({
    queryKey: liveStudentEntryQueryKeys.detail(studentId, arm?.class_arm_id ?? "", termId, point, examId),
    queryFn: async (): Promise<CrudResult<LiveStudentDetail>> => (arm ? throwIfTransient(await getLiveStudentDetail(studentId, arm, termId, point, examId)) : { ok: false, kind: "server" }),
    enabled: !!arm && !british && !!examId,
    refetchOnWindowFocus: false,
  });
  const detail = detailQuery.data?.ok ? detailQuery.data.data : null;

  // --- Comment slots: the class's School Type → its result template (fallback: all three) ---
  const schoolTypeId = armData?.school_type_id ?? null;
  const schoolTypesQuery = useQuery({
    queryKey: schoolTypesService.queryKey,
    queryFn: () => schoolTypesService.list().then(throwIfTransient),
    enabled: !!schoolTypeId,
    staleTime: STRUCTURAL_STALE_TIME_MS,
  });
  const templateId = schoolTypesQuery.data?.ok ? (schoolTypesQuery.data.data.find((type) => type.id === schoolTypeId)?.result_template_id ?? null) : null;
  const templatesQuery = useQuery({
    queryKey: resultTemplatesService.queryKey,
    queryFn: () => resultTemplatesService.list().then(throwIfTransient),
    enabled: !!templateId,
    staleTime: STRUCTURAL_STALE_TIME_MS,
  });
  const templateKey = templatesQuery.data?.ok ? (templatesQuery.data.data.find((template) => template.id === templateId)?.template_key ?? null) : null;
  // A School Types / templates read that fails (e.g. 403 for a teacher) falls back to all three slots.
  const typesSettled = !schoolTypeId || schoolTypesQuery.isFetched || schoolTypesQuery.isError;
  const templatesSettled = !templateId || templatesQuery.isFetched || templatesQuery.isError;
  const slotsSettled = typesSettled && templatesSettled;
  const slots = liveCommentSlots(templateKey);

  const remarksQuery = useQuery({
    queryKey: liveStudentEntryQueryKeys.remarks(studentId, termId, examId),
    queryFn: () => getLiveRemarks(studentId, termId, examId, [...LIVE_COMMENT_TYPES]).then(throwIfTransient),
    enabled: !!examId && !!termId && !british,
    refetchOnWindowFocus: false,
  });
  const serverRemarks = remarksQuery.data?.ok ? remarksQuery.data.data : null;

  // --- Drafts for comments + attendance: only what was edited (server value otherwise) ---
  const identity = `${studentId}:${termId}:${examId}`;
  const [remarkDraft, setRemarkDraft] = useState<Partial<Record<LiveCommentType, string>>>({});
  const [presentDraft, setPresentDraft] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [saving, setSaving] = useState(false);
  const [traitsDialog, setTraitsDialog] = useState<StudentTraitKind | null>(null);
  useEffect(() => {
    setRemarkDraft({});
    setPresentDraft(null);
    setOutcome(null);
  }, [identity]);

  const remarkValue = (type: LiveCommentType) => remarkDraft[type] ?? serverRemarks?.[type] ?? "";
  const changedRemarks = serverRemarks ? slots.filter((type) => remarkDraft[type] !== undefined && remarkValue(type).trim() !== (serverRemarks[type] ?? "").trim()) : [];
  const attendance = detail?.attendance ?? null;
  const serverPresent = attendance?.present === null || attendance?.present === undefined ? "" : String(attendance.present);
  const presentText = presentDraft ?? serverPresent;
  const presentChanged = !!attendance && presentDraft !== null && presentDraft.trim() !== serverPresent;
  const presentValue = attendance ? parsePresent(presentText, attendance.total) : Number.NaN;
  const presentInvalid = presentChanged && Number.isNaN(presentValue);

  const dirtyCount = marks.dirtyCount + changedRemarks.length + (presentChanged ? 1 : 0);
  const invalidCount = marks.invalidCount + (presentInvalid ? 1 : 0);
  const { guarded, dialog } = useUnsavedGuard(dirtyCount);

  const navigate = (patch: Record<string, string>, basePath = pathname) =>
    guarded(() => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      const query = next.toString();
      router.replace(query ? `${basePath}?${query}` : basePath, { scroll: false });
    });

  const armQueryString = new URLSearchParams({ year: armData?.academic_year_id ?? year, arm: armParam, term: termId || term, point });
  if (status !== "all") armQueryString.set("status", status);
  const backHref = `${reportProgressionClassHref(classId)}?${armQueryString}`;
  const studentPath = (id: string) => `${reportProgressionClassHref(classId)}/students/${encodeURIComponent(id)}`;

  // Prev / Next: the arm's list as the arm view shows it (status applied); the whole arm if this student isn't in it.
  const allRows = armData?.items ?? [];
  const filtered = filterByPublishStatus(allRows, status);
  const list = filtered.some((row) => row.student_id === studentId) ? filtered : allRows;
  const index = list.findIndex((row) => row.student_id === studentId);
  const previous = index > 0 ? list[index - 1] : null;
  const nextRow = index >= 0 && index < list.length - 1 ? list[index + 1] : null;

  /** true = everything saved (View Report opens on it). */
  const handleSave = async (): Promise<boolean> => {
    if (!arm || !exam || dirtyCount === 0 || invalidCount > 0) return dirtyCount === 0;
    setSaving(true);
    const result: SaveOutcome = { saved: [], failed: [] };
    const reason = (failed: CrudResult<unknown>) => failureMessage(failed, t) ?? t("setup.crudScreen.errors.saveFailed");

    // 1. Marks: one PUT per changed subject, in order; each reports on its own.
    if (marks.dirtyCount > 0 && sheet) {
      const rows = marks.saveRows() as StudentSubjectMarkInput[];
      const outcomes = await saveLiveStudentSubjectMarks(exam.id, studentId, sheet.class_arm_id, rows);
      for (const item of outcomes) {
        const label = sheet.items.find((row) => row.subject_id === item.subject_id)?.subject_name ?? item.subject_id;
        if (item.result.ok) result.saved.push(label);
        else result.failed.push({ label, reason: reason(item.result) });
      }
    }
    // 2. Comments: one term-remark PUT per changed slot.
    for (const type of changedRemarks) {
      const label = k(`fields.roles.${type}`);
      const saved = await saveLiveRemark(studentId, termId, type, exam.id, remarkValue(type).trim());
      if (saved.ok) {
        result.saved.push(label);
        queryClient.setQueryData<CrudResult<Partial<Record<LiveCommentType, string>>>>(liveStudentEntryQueryKeys.remarks(studentId, termId, examId), (current) =>
          current?.ok ? { ok: true, data: { ...current.data, [type]: saved.data } } : current,
        );
        setRemarkDraft((current) => {
          const next = { ...current };
          delete next[type];
          return next;
        });
      } else {
        result.failed.push({ label, reason: reason(saved) });
      }
    }
    // 3. Attendance (stored per term; any exam of the term addresses it).
    if (presentChanged && !Number.isNaN(presentValue)) {
      const label = k("sections.attendance");
      const saved = await saveLiveAttendance(exam.id, arm.class_arm_id, studentId, presentValue);
      if (saved.ok) {
        result.saved.push(label);
        queryClient.setQueryData<CrudResult<LiveStudentDetail>>(liveStudentEntryQueryKeys.detail(studentId, arm.class_arm_id, termId, point, examId), (current) =>
          current?.ok ? { ok: true, data: { ...current.data, attendance: saved.data } } : current,
        );
        setPresentDraft(null);
      } else {
        result.failed.push({ label, reason: reason(saved) });
      }
    }

    setSaving(false);
    setOutcome(result.failed.length > 0 ? result : null);
    if (result.failed.length === 0) showToast(k("toast.saved"));
    else showToast(k("live.partialToast", { count: result.failed.length }), "error");
    // Refetch what the save touched. The marks sheet keeps any subject that failed as unsaved (useStudentMarksEntry).
    void queryClient.invalidateQueries({ queryKey: ["exam", "marks"] });
    void queryClient.invalidateQueries({ queryKey: resultsQueryKeys.all });
    void queryClient.invalidateQueries({ queryKey: reportQueryKeys.all });
    invalidateReportProgression(queryClient);
    return result.failed.length === 0;
  };

  // --- View Report (rpViewer live): the read-only preview of what's SAVED, for this point's exam ---
  const viewerOn = liveReportPreviewEnabled();
  const [reportOpen, setReportOpen] = useState(false);
  const [saveBeforeReport, setSaveBeforeReport] = useState(false);
  const armItems = armData?.items;
  const previewRow = useMemo(() => armItems?.find((row) => row.student_id === studentId) ?? detail?.row ?? null, [armItems, studentId, detail]);
  const reportSource = useLiveReportSource(viewerOn ? armData : null, previewRow, point, examId);
  const openReport = () => {
    if (dirtyCount > 0) setSaveBeforeReport(true);
    else setReportOpen(true);
  };
  const saveThenOpenReport = async () => {
    setSaveBeforeReport(false);
    if (await handleSave()) setReportOpen(true);
  };

  const discard = () => {
    marks.discard();
    setRemarkDraft({});
    setPresentDraft(null);
    setOutcome(null);
  };

  if (!canView) return <Notice tone="warning">{t("exam.reportProgression.noAccess")}</Notice>;

  const back = (
    <button type="button" onClick={() => guarded(() => router.push(backHref))} className="inline-flex w-fit items-center gap-1 text-sm font-medium text-accent hover:underline">
      <span aria-hidden>←</span> {k("back")}
    </button>
  );

  if (!armParam) {
    return (
      <div className="flex flex-col gap-5">
        <Link href={`${reportProgressionClassHref(classId)}`} className="inline-flex w-fit items-center gap-1 text-sm font-medium text-accent hover:underline">
          <span aria-hidden>←</span> {k("back")}
        </Link>
        <Notice>{t("exam.reportProgression.live.chooseArm")}</Notice>
      </div>
    );
  }
  if (armQuery.isPending) return <div className="flex flex-col gap-5">{back}<Notice>{t("exam.marks.loading")}</Notice></div>;
  if (!armData || !arm) {
    return (
      <div className="flex flex-col gap-5">
        {back}
        <Notice tone="error">{failureMessage(armQuery.data, t) ?? t("setup.dataTable.errors.loadFailed")}</Notice>
      </div>
    );
  }
  if (british || sheetBritish) {
    return (
      <div className="flex flex-col gap-5">
        {back}
        <Notice>{k("live.british")}</Notice>
      </div>
    );
  }

  const listRow = allRows.find((row) => row.student_id === studentId) ?? null;
  const studentName = live?.name || detail?.row.student_name || listRow?.student_name || "…";
  const seatNo = live?.seat_no || detail?.row.admission_no || listRow?.admission_no || "";
  const summary = marks.summary?.mode === "component_based" ? marks.summary : null;
  // Traits: General (the British case returned above), the Exam point with its exam, and rpTraits live.
  const traitsApply = studentTraitsLive() && point === "exam" && !!exam;

  // --- Marks body ------------------------------------------------------------------------------
  let table: ReactNode;
  if (examsQuery.isPending) table = <Notice>{t("exam.marks.loading")}</Notice>;
  else if (!examsQuery.data?.ok) table = <Notice tone="error">{failureMessage(examsQuery.data, t) ?? t("setup.dataTable.errors.loadFailed")}</Notice>;
  else if (!exam) table = <Notice>{k("empty.noExams")}</Notice>;
  else if (sheetQuery.isPending) table = <Notice>{t("exam.marks.loading")}</Notice>;
  else if (!sheet) table = <Notice tone="error">{failureMessage(sheetQuery.data, t) ?? t("setup.dataTable.errors.loadFailed")}</Notice>;
  else if (marks.blocker) table = <Notice tone={marks.blocker === "noSubjects" ? "muted" : "warning"}>{k(`notices.${marks.blocker}`)}</Notice>;
  else table = marks.grid;

  // --- Comments + attendance -----------------------------------------------------------------------
  let fieldsBody: ReactNode = null;
  if (exam) {
    if (remarksQuery.isPending || !slotsSettled) {
      fieldsBody = <Notice>{t("exam.marks.loading")}</Notice>;
    } else if (!serverRemarks) {
      fieldsBody = <Notice tone="error">{failureMessage(remarksQuery.data, t) ?? k("live.remarksError")}</Notice>;
    } else {
      const attendanceBox = attendance ? (
        <AttendanceBox
          total={attendance.total}
          basis={null}
          editable
          value={presentText}
          invalid={presentInvalid}
          onChange={(value) => setPresentDraft(value)}
        />
      ) : null;
      fieldsBody = (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {slots.map((type) => {
            const comment = (
              <CommentField
                field={{ kind: "comment", key: type, role: type, editable: true, graded: false }}
                value={remarkValue(type)}
                onChange={(value) => setRemarkDraft((current) => ({ ...current, [type]: value }))}
                grade={null}
              />
            );
            // The attendance box sits in front of the class-teacher comment (§7.23).
            if (type !== "class_teacher" || !attendanceBox) return <div key={type} className="min-w-0">{comment}</div>;
            return (
              <div key={type} className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start md:col-span-2">
                {attendanceBox}
                <div className="min-w-0 flex-1">{comment}</div>
              </div>
            );
          })}
        </div>
      );
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {back}
        <div className="flex flex-wrap gap-2">
          <AnalyzeWithAiButton />
          {viewerOn && reportSource ? (
            <Button type="button" variant="secondary" onClick={openReport} disabled={saving} className="h-10 px-4 text-sm">
              {k("viewReport.action")}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Toolbar: find a student · term · point (· exam) … Prev / Next */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div className="grid flex-1 grid-cols-1 gap-3 sm:grid-cols-2 lg:max-w-4xl lg:grid-cols-4">
          <SearchableSelect
            id="student-entry-search"
            label={k("search.label")}
            placeholder={k("search.placeholder")}
            options={allRows.map((row) => ({ value: row.student_id, label: row.student_name, searchText: row.admission_no }))}
            loading={armQuery.isFetching && allRows.length === 0}
            value={studentId}
            onChange={(id) => id && id !== studentId && navigate({}, studentPath(id))}
          />
          <SelectField id="student-entry-term" label={t("exam.marks.filters.term")} value={termId} onChange={(event) => navigate({ term: event.target.value, exam: "" })}>
            {armData.terms.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </SelectField>
          <PointSelect id="student-entry-point" value={point} onChange={(value) => navigate({ point: value, exam: "" })} />
          {exams.length > 1 ? (
            <SelectField id="student-entry-exam" label={t("exam.marks.filters.exam")} value={examId} onChange={(event) => navigate({ exam: event.target.value })}>
              {exams.map((item) => (
                <option key={item.id} value={item.id}>
                  {examOptionLabel(item, t)}
                </option>
              ))}
            </SelectField>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" disabled={!previous} onClick={() => previous && navigate({}, studentPath(previous.student_id))} className="h-10 px-3 text-sm" title={previous?.student_name}>
            ← {k("nav.previous")}
          </Button>
          {index >= 0 ? <span className="whitespace-nowrap text-xs text-text-muted">{k("nav.position", { index: index + 1, count: list.length })}</span> : null}
          <Button type="button" variant="secondary" disabled={!nextRow} onClick={() => nextRow && navigate({}, studentPath(nextRow.student_id))} className="h-10 px-3 text-sm" title={nextRow?.student_name}>
            {k("nav.next")} →
          </Button>
        </div>
      </div>

      {/* Student card: identity · marks summary · progression (backend %, display-only) */}
      <div className="flex flex-col gap-4 rounded-xl border border-border bg-surface p-4 sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 items-center gap-4">
            <StudentAvatar name={studentName} photoUrl={null} />
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-lg font-semibold text-text-primary">{studentName}</h2>
                <span className="rounded-md bg-category-amber-tint px-2 py-0.5 text-xs font-medium text-text-primary">{k("classArm", { class: arm.class_name, arm: arm.arm_name })}</span>
                {seatNo ? <span className="text-xs text-text-muted">{seatNo}</span> : null}
              </div>
              <div className="grid grid-cols-2 gap-x-8 gap-y-2 sm:grid-cols-3">
                <InfoItem label={k("summary.passMarks")} value={k("summary.marksValue", { marks: summary ? summary.passMark : "—" })} />
                <InfoItem label={k("summary.totalMarks")} value={k("summary.marksValue", { marks: summary ? summary.outOf : "—" })} />
                <InfoItem label={k("summary.subjects")} value={summary ? k("summary.subjectsValue", { count: summary.subjects, done: summary.completed }) : "—"} />
              </div>
            </div>
          </div>
          {traitsApply ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button type="button" onClick={() => setTraitsDialog("psychomotor")} className="h-10 bg-text-primary px-4 text-sm text-surface hover:opacity-90">
                {k("traits.psychomotor")}
              </Button>
              <Button type="button" onClick={() => setTraitsDialog("affective")} className="h-10 bg-text-primary px-4 text-sm text-surface hover:opacity-90">
                {k("traits.affective")}
              </Button>
            </div>
          ) : null}
        </div>
        <div className="flex flex-col gap-1.5 border-t border-border pt-3">
          <span className="text-xs text-text-muted">{k("summary.progression")}</span>
          {detail ? (
            <>
              <ProgressionBar percent={detail.row.progression_percent} label={k("summary.progressionOf", { name: studentName })} />
              {detail.row.missing.length > 0 ? <p className="text-xs text-text-secondary">{k("summary.missing", { items: detail.row.missing.map(missingLabel).join(" · ") })}</p> : null}
            </>
          ) : detailQuery.isPending && !!examId ? (
            <p className="text-xs text-text-muted">{t("exam.marks.loading")}</p>
          ) : (
            <p className="text-xs text-text-muted">{examId ? (failureMessage(detailQuery.data, t) ?? k("live.detailError")) : "—"}</p>
          )}
        </div>
      </div>

      {sheet && !sheet.entry_open ? (
        <div role="status" className="rounded-md border border-border bg-category-amber-tint px-4 py-3 text-sm text-text-primary">
          {k("live.entryClosed")}
        </div>
      ) : null}
      {invalidCount > 0 ? (
        <div role="alert" className="rounded-md border border-error px-4 py-3 text-sm text-error">
          {k("errors.invalidCount", { count: invalidCount })}
        </div>
      ) : null}
      {outcome ? (
        <div role="alert" className="flex flex-col gap-1 rounded-md border border-error px-4 py-3 text-sm">
          <p className="font-medium text-error">{k("live.failedTitle", { count: outcome.failed.length })}</p>
          <ul className="list-disc pl-5 text-text-primary">
            {outcome.failed.map((item) => (
              <li key={item.label}>{k("live.failedItem", { item: item.label, reason: item.reason })}</li>
            ))}
          </ul>
          {outcome.saved.length > 0 ? <p className="text-text-secondary">{k("live.savedItems", { items: outcome.saved.join(", ") })}</p> : null}
        </div>
      ) : null}

      {/* Marks (one row per subject), then the template's comments + attendance */}
      <section aria-labelledby="student-entry-table-title" className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-surface p-4 sm:p-5">
        <div className="flex flex-col gap-1">
          <h3 id="student-entry-table-title" className="text-base font-semibold text-text-primary">
            {exam ? `${armData.term_name} ${exams.length > 1 ? exam.name : t(`exam.reportProgression.points.${point}`)}` : armData.term_name}
          </h3>
          {!marks.readOnly ? <p className="text-xs text-text-muted">{t("exam.marks.info.autoTick")}</p> : null}
        </div>
        {table}

        {fieldsBody ? (
          <div aria-labelledby="report-fields-title" className="flex flex-col gap-4 rounded-lg border border-border bg-background p-4">
            <div className="flex flex-col gap-0.5">
              <h4 id="report-fields-title" className="text-sm font-semibold text-text-primary">{k("fields.title")}</h4>
              <p className="text-xs text-text-muted">{k("fields.subtitle")}</p>
            </div>
            {fieldsBody}
          </div>
        ) : null}
      </section>

      {exam ? (
        <div className="sticky bottom-0 z-10 flex flex-col gap-3 rounded-xl border border-border bg-surface p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-text-secondary">{dirtyCount > 0 ? k("saveBar.unsaved", { count: dirtyCount }) : k("saveBar.allSaved")}</p>
          <div className="flex gap-3">
            <Button type="button" variant="secondary" disabled={dirtyCount === 0 || saving} onClick={discard} className="h-10 px-4 text-sm">
              {k("saveBar.discard")}
            </Button>
            <Button type="button" onClick={() => void handleSave()} disabled={dirtyCount === 0 || invalidCount > 0 || saving} className="h-10 px-4 text-sm">
              {saving ? t("common.saving") : k("saveBar.save")}
            </Button>
          </div>
        </div>
      ) : null}
      {traitsApply ? (
        <StudentTraitsModal
          kind={traitsDialog}
          studentId={studentId}
          termId={termId}
          live={{ schoolTypeId, studentName, className: arm.class_name, armName: arm.arm_name }}
          onClose={() => setTraitsDialog(null)}
        />
      ) : null}
      {dialog}
      {viewerOn ? (
        <>
          <ConfirmDialog
            isOpen={saveBeforeReport}
            title={k("viewReport.saveTitle")}
            message={invalidCount > 0 ? k("viewReport.invalid", { count: invalidCount }) : k("viewReport.saveMessage", { count: dirtyCount })}
            confirmLabel={k("viewReport.saveAndView")}
            isConfirming={saving}
            onCancel={() => setSaveBeforeReport(false)}
            onConfirm={() => (invalidCount > 0 ? setSaveBeforeReport(false) : void saveThenOpenReport())}
          />
          <StudentReportViewer
            student={{ id: studentId, name: studentName }}
            termId={termId}
            isOpen={reportOpen}
            defaultVariant={variantOfPoint(point)}
            domain="rpViewer"
            source={reportSource}
            onClose={() => setReportOpen(false)}
          />
        </>
      ) : null}
    </div>
  );
}
