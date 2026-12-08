"use client";

import { useTranslations } from "next-intl";
import { SelectField } from "@/components/ui/Select";
import { TextareaField } from "@/components/ui/Textarea";
import type { CommentGrades, ReportField } from "@/lib/exam/reportProgression/studentEntryApi";
import { GenerateWithAiButton } from "@/components/exam/reportProgression/progressionShared";

/** The report comment limit on screen (what fits the printed box; the backend allows more). */
export const REMARK_MAX = 500;

/**
 * One report comment. British Form Tutor / Boarding House: its grade (the
 * British Progress Grade scale) sits in front of it, as the report prints it.
 * "Generate with AI" is the Phase 5 hook (drafts the comment as
 * term_remark.source = ai_draft) — disabled until then.
 */
export function CommentField({
  field,
  value,
  onChange,
  grade,
}: {
  field: Extract<ReportField, { kind: "comment" }>;
  value: string;
  onChange: (value: string) => void;
  grade: { scale: CommentGrades["scale"]; value: string; onChange: (value: string) => void } | null;
}) {
  const t = useTranslations("exam.reportProgression.entry.fields");
  const id = `report-comment-${field.key}`;
  const textarea = (
    <TextareaField
        id={id}
        label={t(`roles.${field.role}`)}
        value={value}
        maxLength={REMARK_MAX}
        rows={3}
        readOnly={!field.editable}
        disabled={!field.editable}
        placeholder={field.editable ? t("placeholder") : t("empty")}
        onChange={(event) => onChange(event.target.value)}
      />
  );
  return (
    <div className="flex flex-col gap-1">
      {grade ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
          <div className="w-full shrink-0 sm:w-44">
            <SelectField
              id={`${id}-grade`}
              label={t("grade.label")}
              value={grade.value}
              disabled={!field.editable}
              onChange={(event) => grade.onChange(event.target.value)}
            >
              <option value="">{t("grade.none")}</option>
              {grade.scale.map((level) => (
                <option key={level.id} value={level.id}>
                  {t("grade.option", { value: level.value, label: level.label })}
                </option>
              ))}
            </SelectField>
          </div>
          <div className="min-w-0 flex-1">{textarea}</div>
        </div>
      ) : (
        textarea
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-text-muted">
          {field.editable ? t("count", { count: value.length, max: REMARK_MAX }) : t(field.key === "class_teacher" ? "readOnlyClassTeacher" : "readOnlyOther")}
        </span>
        {field.editable ? <GenerateWithAiButton /> : null}
      </div>
    </div>
  );
}

/**
 * Present-count entry; absent = total − present. `basis` (mock) shows how
 * the total was derived (open days × sessions a day); live sends only the
 * total.
 */
export function AttendanceBox({
  total,
  basis,
  editable,
  value,
  invalid,
  onChange,
}: {
  total: number;
  basis: { days: number; sessions: number } | null;
  editable: boolean;
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  const t = useTranslations("exam.reportProgression.entry.attendance");
  const parsed = value.trim() && !invalid ? Number(value) : null;
  const absent = parsed === null ? null : total - parsed;
  return (
    <div className="flex w-full flex-col gap-1.5 rounded-lg border border-border bg-background p-3 md:w-56">
      <label htmlFor="report-attendance-present" className="text-sm font-medium text-text-primary">
        {t("label")}
      </label>
      <div className="flex items-center gap-2">
        <input
          id="report-attendance-present"
          type="number"
          inputMode="numeric"
          min={0}
          max={total}
          step={1}
          value={value}
          disabled={!editable}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={invalid || undefined}
          className={`h-10 w-24 rounded-md border bg-surface px-2 text-center text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-accent disabled:cursor-not-allowed disabled:opacity-60 ${
            invalid ? "border-error text-error" : "border-border"
          }`}
        />
        <span className="text-sm text-text-secondary">{t("outOf", { total })}</span>
      </div>
      <span className="text-xs text-text-muted">{t("absent", { absent: absent ?? "—" })}</span>
      {basis ? <span className="text-xs text-text-muted">{t("basis", { days: basis.days, sessions: basis.sessions })}</span> : null}
      {invalid ? <span className="text-xs text-error">{t("invalid", { total })}</span> : null}
      {!editable ? <span className="text-xs text-text-muted">{t("readOnly")}</span> : null}
    </div>
  );
}
