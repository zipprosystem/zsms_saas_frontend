"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { WideModal } from "@/components/ui/WideModal";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { ConfirmDialog } from "@/components/setup/ConfirmDialog";
import { throwIfTransient } from "@/lib/setup/crudTypes";
import { resultsQueryKeys } from "@/lib/exam/resultsApi";
import { reportQueryKeys } from "@/lib/exam/report/reportPayload";
import { invalidateReportProgression } from "@/lib/exam/reportProgression/reportProgressionApi";
import {
  getStudentTraitEntry,
  saveStudentTraits,
  studentTraitsQueryKey,
  type LiveTraitContext,
  type StudentTraitEntry,
  type StudentTraitKind,
  type TraitSaveOutcome,
} from "@/lib/exam/reportProgression/studentTraitsApi";
import type { CrudResult } from "@/lib/setup/crudTypes";
import { failureMessage, Notice } from "@/components/exam/examEntryShared";
import { StudentAvatar } from "@/components/exam/reportProgression/progressionShared";

/** item key -> progress_grade_id (null = not rated). */
type Ratings = Record<string, string | null>;

function ratingsOf(entry: StudentTraitEntry): Ratings {
  return Object.fromEntries(entry.items.map((item) => [item.key, item.progress_grade_id]));
}

/**
 * Report Progression › student entry: rate one student's Psychomotor
 * Skills or Affective Domain (Figma 2499:352523 / 2499:352196). Rows = the
 * class's School Type master list; columns = the General Progress Grade
 * scale; one level per row (radio — the Figma draws boxes). Only the
 * changed rows are sent. Live (EXAM_LIVE.rpTraits) the entry is composed
 * from three reads and saved one skill per PUT, so a save can partly fail:
 * the failed rows stay changed on screen (with the reason) for a retry.
 */
export function StudentTraitsModal({
  kind,
  studentId,
  termId,
  live,
  onClose,
}: {
  /** null = closed. */
  kind: StudentTraitKind | null;
  studentId: string;
  termId: string;
  /** The live entry's School Type + header (required when rpTraits is live). */
  live?: LiveTraitContext;
  onClose: () => void;
}) {
  const t = useTranslations();
  const k = (key: string, values?: Record<string, string | number>) => t(`exam.reportProgression.traits.${key}`, values);
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  // Keep the last kind while the close animation runs.
  const [shownKind, setShownKind] = useState<StudentTraitKind>("psychomotor");
  useEffect(() => {
    if (kind) setShownKind(kind);
  }, [kind]);
  const isOpen = kind !== null;

  const query = useQuery({
    queryKey: studentTraitsQueryKey(studentId, termId, shownKind),
    queryFn: () => getStudentTraitEntry(studentId, termId, shownKind, live).then(throwIfTransient),
    enabled: isOpen && !!studentId && !!termId,
    // A focus refetch would reset the draft mid-edit.
    refetchOnWindowFocus: false,
  });
  const entry = query.data?.ok ? query.data.data : null;
  const baseline = useMemo(() => (entry ? ratingsOf(entry) : {}), [entry]);
  const [draft, setDraft] = useState<Ratings>({});
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** The rows of the last save that failed (label + reason), and their values kept for a retry. */
  const [failed, setFailed] = useState<Array<{ key: string; label: string; reason: string }>>([]);
  const [retry, setRetry] = useState<Ratings>({});

  // A fresh draft each time the modal opens on (re)loaded data — keeping any rows whose save failed.
  useEffect(() => {
    if (isOpen) setDraft({ ...baseline, ...retry });
    else {
      // Keep the SAME empty values when there's nothing to clear: `retry` is a
      // dependency here, so a fresh {} on every closed render re-ran this
      // effect forever (the modal is always mounted, closed, on View Details).
      // That endless update loop starved the router's transition: "Back to
      // Class Progression" silently did nothing (no URL change, no error).
      setSaveError(null);
      setFailed((current) => (current.length === 0 ? current : []));
      setRetry((current) => (Object.keys(current).length === 0 ? current : {}));
    }
  }, [isOpen, baseline, retry]);

  const changed = entry ? entry.items.filter((item) => (draft[item.key] ?? null) !== (baseline[item.key] ?? null)).map((item) => item.key) : [];
  const dirty = changed.length > 0;
  const editable = !!entry?.editable;

  const reasonOf = (result: CrudResult<unknown>) => failureMessage(result, t) ?? t("setup.crudScreen.errors.saveFailed");
  const mutation = useMutation({
    mutationFn: (sent: Ratings): Promise<{ sent: Ratings; outcome: TraitSaveOutcome }> =>
      saveStudentTraits(studentId, termId, shownKind, sent).then((outcome) => ({ sent, outcome })),
    onSuccess: ({ sent, outcome }) => {
      const key = studentTraitsQueryKey(studentId, termId, shownKind);
      if (outcome.entry) {
        const fresh: CrudResult<StudentTraitEntry> = { ok: true, data: outcome.entry };
        queryClient.setQueryData<CrudResult<StudentTraitEntry>>(key, fresh);
      } else if (outcome.saved.length > 0) {
        // Live answers per row: apply what saved to the cached entry now (the refetch below confirms it).
        const savedKeys = new Set(outcome.saved);
        queryClient.setQueryData<CrudResult<StudentTraitEntry>>(key, (current) =>
          current?.ok
            ? { ok: true, data: { ...current.data, items: current.data.items.map((item) => (savedKeys.has(item.key) ? { ...item, progress_grade_id: sent[item.key] ?? null } : item)) } }
            : current,
        );
      }
      if (outcome.saved.length > 0) {
        // Completeness (student + class bars), the report payload and the Results traits status all read these ratings.
        invalidateReportProgression(queryClient);
        void queryClient.invalidateQueries({ queryKey: reportQueryKeys.all });
        void queryClient.invalidateQueries({ queryKey: resultsQueryKeys.all });
      }
      if (outcome.failed.length === 0) {
        setRetry({});
        showToast(k(`saved.${shownKind}`));
        onClose();
        return;
      }
      const labelOf = (itemKey: string) => entry?.items.find((item) => item.key === itemKey)?.label ?? itemKey;
      setFailed(outcome.failed.map((item) => ({ key: item.key, label: labelOf(item.key), reason: reasonOf(item.result) })));
      setRetry(Object.fromEntries(outcome.failed.map((item) => [item.key, sent[item.key] ?? null])));
      showToast(t("exam.reportProgression.entry.live.partialToast", { count: outcome.failed.length }), "error");
    },
    onError: () => setSaveError(t("setup.crudScreen.errors.saveFailed")),
  });

  const requestClose = () => {
    if (dirty && !mutation.isPending) setConfirmDiscard(true);
    else onClose();
  };

  /** One level per row; picking the chosen level again clears the row. */
  const pick = (key: string, levelId: string) => setDraft((current) => ({ ...current, [key]: current[key] === levelId ? null : levelId }));

  const loadError = query.data && !query.data.ok ? failureMessage(query.data, t) : query.isError ? t("setup.dataTable.errors.loadFailed") : null;
  const rated = entry ? entry.items.filter((item) => !!draft[item.key]).length : 0;
  /** Something to rate: skills listed and a scale to rate them on. */
  const ready = !!entry && entry.items.length > 0 && entry.rating_scale.length > 0;

  return (
    <>
      <WideModal
        isOpen={isOpen}
        onClose={requestClose}
        back={{ label: k("back"), onClick: requestClose }}
        title={k(`title.${shownKind}`)}
        subtitle={k("subtitle")}
        size="2xl"
        footer={
          <>
            <span className="text-xs text-text-muted">{ready && entry ? k("ratedCount", { rated, total: entry.items.length }) : ""}</span>
            {editable && ready ? (
              <Button
                type="button"
                onClick={() => {
                  setSaveError(null);
                  setFailed([]);
                  mutation.mutate(Object.fromEntries(changed.map((itemKey) => [itemKey, draft[itemKey] ?? null])));
                }}
                disabled={!dirty || mutation.isPending}
                className="h-10 px-5 text-sm"
              >
                {mutation.isPending ? k("saving") : k(`save.${shownKind}`)}
              </Button>
            ) : null}
          </>
        }
      >
        <div className="flex flex-col gap-5">
          {entry ? (
            <div className="flex flex-wrap items-center gap-2">
              <StudentAvatar name={entry.student.name} photoUrl={entry.student.photo_url} size="sm" />
              <span className="text-sm font-semibold text-text-primary">{entry.student.name}</span>
              <span className="rounded-md bg-category-amber-tint px-2 py-0.5 text-xs font-medium text-text-primary">
                {t("exam.reportProgression.entry.classArm", { class: entry.class_name, arm: entry.arm_name })}
              </span>
            </div>
          ) : null}

          {saveError ? <Notice tone="error">{saveError}</Notice> : null}
          {failed.length > 0 ? (
            <div role="alert" className="flex flex-col gap-1 rounded-md border border-error px-4 py-3 text-sm">
              <p className="font-medium text-error">{t("exam.reportProgression.entry.live.failedTitle", { count: failed.length })}</p>
              <ul className="list-disc pl-5 text-text-primary">
                {failed.map((item) => (
                  <li key={item.key}>{t("exam.reportProgression.entry.live.failedItem", { item: item.label, reason: item.reason })}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {loadError ? <Notice tone="error">{loadError}</Notice> : null}
          {query.isLoading ? <p className="text-sm text-text-muted">{k("loading")}</p> : null}

          {entry && !editable ? <Notice>{k("readOnly")}</Notice> : null}
          {entry && entry.rating_scale.length === 0 ? <Notice tone="warning">{k("noScale")}</Notice> : null}
          {entry && entry.items.length === 0 ? <Notice tone="warning">{k(`noItems.${shownKind}`)}</Notice> : null}

          {entry?.legacy_rating ? <Notice>{k(`legacy.${shownKind}`)}</Notice> : null}

          {ready && entry ? (
            <div className="overflow-x-auto rounded-xl border border-border">
              <table className="w-full min-w-[640px] border-collapse text-sm">
                <thead>
                  <tr className="bg-brand-tint text-left text-text-primary">
                    <th scope="col" className="w-14 px-4 py-3 font-medium">
                      {k("columns.serial")}
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      {k(`columns.item.${shownKind}`)}
                    </th>
                    {entry.rating_scale.map((level) => (
                      <th key={level.id} scope="col" title={level.label} className="min-w-14 px-2 py-3 text-center font-medium">
                        {level.value}
                        {level.label !== level.value ? <span className="sr-only"> — {level.label}</span> : null}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {entry.items.map((item, index) => {
                    const chosen = draft[item.key] ?? null;
                    const rowChanged = chosen !== (baseline[item.key] ?? null);
                    return (
                      <tr key={item.key} className={`border-t border-border ${rowChanged ? "bg-background" : ""}`}>
                        <td className="px-4 py-4 text-text-secondary">{index + 1}</td>
                        <th scope="row" className="px-4 py-4 text-left font-normal text-text-primary">
                          {item.label}
                        </th>
                        {entry.rating_scale.map((level) => (
                          <td key={level.id} className="px-2 py-4 text-center">
                            <input
                              type="radio"
                              name={`trait-${item.key}`}
                              checked={chosen === level.id}
                              disabled={!editable}
                              // onClick (not onChange) so re-picking the chosen level clears it.
                              onClick={() => pick(item.key, level.id)}
                              onChange={() => undefined}
                              aria-label={k("aria.rate", { item: item.label, level: level.label !== level.value ? `${level.value} — ${level.label}` : level.value })}
                              className="h-4 w-4 cursor-pointer accent-accent disabled:cursor-not-allowed"
                            />
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
          {editable && ready ? <p className="text-xs text-text-muted">{k("hint")}</p> : null}
        </div>
      </WideModal>

      <ConfirmDialog
        isOpen={confirmDiscard}
        title={k("discard.title")}
        message={k("discard.message")}
        confirmLabel={k("discard.confirm")}
        onConfirm={() => {
          setConfirmDiscard(false);
          onClose();
        }}
        onCancel={() => setConfirmDiscard(false)}
      />
    </>
  );
}
