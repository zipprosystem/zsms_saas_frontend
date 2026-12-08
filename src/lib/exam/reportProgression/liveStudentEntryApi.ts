import type { CrudResult } from "@/lib/setup/crudTypes";
import { examSender } from "@/lib/exam/examApi";
import type { LiveArm } from "@/lib/exam/liveArmScope";
import {
  liveProgressionRowFromWire,
  type ProgressionPoint,
  type ProgressionStudent,
  variantOfPoint,
} from "@/lib/exam/reportProgression/reportProgressionApi";

/**
 * Report Progression › View Details on the DEPLOYED backend
 * (EXAM_LIVE.rpStudentEntry) — GENERAL only. Read via gh at backend main
 * 5e5bd0a (2026-12-08). Every call is on rpStudentEntry's own sender; keys
 * live under ["exam", "rp-entry", "live", …]. The marks pivot itself is in
 * examApi.ts ("LIVE STUDENT-WISE") so it shares the marks store and keys.
 *
 *   GET erp/report-progression/:studentId?class_arm_id=&term_id=&variant=&exam_id=
 *     -> the arm-view row (name, seat_no, completeness{…}, latest_activity_*,
 *        report_card) + attendance { present, absent, total } + exam_id,
 *        variant, assessment_mode, traits[], term_remarks[{ type, body }].
 *     term_remarks carry NO exam_id (every point's rows for the term come
 *     back mixed), so the comment VALUES are read per slot below instead.
 *     Completeness is display-only (backend-computed).
 *
 *   GET erp/term-remarks?student_id=&term_id=&type=&exam_id=
 *     -> { …, exam_id, type, body, source, is_final } — the row for exactly
 *        this point (exam_id), else the term's legacy row (exam_id null),
 *        else an empty body. Read follows the results scope.
 *   PUT erp/term-remarks?student_id=&term_id=&type=&exam_id=
 *     body { body (≤ 20000), source?: manual|ai_draft, is_final? } — ONE
 *     remark per request, upserted per (student, term, exam, type).
 *     Who writes (DEC-009 / DEC-013 interim matrix, backend-enforced — no
 *     frontend gate): class_teacher / form_tutor = an exam admin
 *     (school_admin or examinations.manage) or the arm's DIRECTLY-assigned
 *     class teacher; head_teacher / principal / house_master = exam admin
 *     only. Otherwise 403.
 *
 *   PUT erp/results/attendance   (results module, not RP)
 *     body { exam_id, class_arm_id, rows: [{ student_id, present (int 0..400) }] }
 *     -> { exam_id, class_arm_id, total_days, items[{ student_id, present,
 *          absent, total }] }
 *     Stored per TERM (student_term_attendance by class term × arm ×
 *     student), so any exam of the term addresses it. The backend CLAMPS
 *     present to 0..total silently — the screen validates first. Route:
 *     school_admin / teacher role or examinations.manage, then the results
 *     scope; 404 STUDENT_RESULT_NOT_FOUND when the student isn't on the
 *     arm's roster for the term.
 */

const send = examSender("rpStudentEntry");

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function wholeOrNull(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * The General comment slots, as term_remark types, in print order. The
 * frontend decides which the class's result template carries; mirrors what
 * the backend's completeness counts (report-progression.rules
 * commentSlotsForTemplate) so a report can reach 100%:
 *   nigerian_primary -> class teacher + head teacher;
 *   any other / unknown template -> class teacher + head teacher + principal.
 * The class-teacher slot is stored as `class_teacher` (the backend reads
 * form_tutor or class_teacher for it).
 */
export const LIVE_COMMENT_TYPES = ["class_teacher", "head_teacher", "principal"] as const;
export type LiveCommentType = (typeof LIVE_COMMENT_TYPES)[number];

export function liveCommentSlots(templateKey: string | null): LiveCommentType[] {
  return templateKey === "nigerian_primary" ? ["class_teacher", "head_teacher"] : [...LIVE_COMMENT_TYPES];
}

export type LiveAttendance = { present: number | null; absent: number | null; total: number };

export type LiveStudentDetail = {
  row: ProgressionStudent;
  attendance: LiveAttendance | null;
  exam_id: string;
  assessment_mode: "component_based" | "grade_based";
};

export const liveStudentEntryQueryKeys = {
  all: ["exam", "rp-entry", "live"] as const,
  detail: (studentId: string, armId: string, termId: string, point: ProgressionPoint, examId: string) =>
    ["exam", "rp-entry", "live", "detail", studentId, armId, termId, point, examId] as const,
  remarks: (studentId: string, termId: string, examId: string) => ["exam", "rp-entry", "live", "remarks", studentId, termId, examId] as const,
};

function detailFromWire(arm: LiveArm): (data: unknown) => LiveStudentDetail | null {
  return (data) => {
    const r = rec(data);
    const row = liveProgressionRowFromWire(r, arm);
    if (!row) return null;
    const attendance = r.attendance && typeof r.attendance === "object" ? rec(r.attendance) : null;
    const total = wholeOrNull(attendance?.total);
    return {
      row,
      attendance: attendance && total !== null ? { present: wholeOrNull(attendance.present), absent: wholeOrNull(attendance.absent), total } : null,
      exam_id: typeof r.exam_id === "string" ? r.exam_id : "",
      assessment_mode: r.assessment_mode === "grade_based" ? "grade_based" : "component_based",
    };
  };
}

export function getLiveStudentDetail(studentId: string, arm: LiveArm, termId: string, point: ProgressionPoint, examId: string): Promise<CrudResult<LiveStudentDetail>> {
  const query = new URLSearchParams({ class_arm_id: arm.class_arm_id, term_id: termId, variant: variantOfPoint(point) });
  if (examId) query.set("exam_id", examId);
  return send("GET", `erp/report-progression/${encodeURIComponent(studentId)}?${query}`, undefined, detailFromWire(arm));
}

function remarkPath(studentId: string, termId: string, type: LiveCommentType, examId: string): string {
  return `erp/term-remarks?${new URLSearchParams({ student_id: studentId, term_id: termId, type, exam_id: examId })}`;
}

function remarkBody(data: unknown): string | null {
  const r = rec(data);
  return typeof r.body === "string" ? r.body : null;
}

/** The point's comment for each slot ("" = none yet). One GET per slot; the first failure fails the read. */
export async function getLiveRemarks(studentId: string, termId: string, examId: string, slots: LiveCommentType[]): Promise<CrudResult<Partial<Record<LiveCommentType, string>>>> {
  const results = await Promise.all(slots.map((type) => send("GET", remarkPath(studentId, termId, type, examId), undefined, remarkBody)));
  const values: Partial<Record<LiveCommentType, string>> = {};
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    if (!result.ok) return result;
    values[slots[index]] = result.data;
  }
  return { ok: true, data: values };
}

export function saveLiveRemark(studentId: string, termId: string, type: LiveCommentType, examId: string, body: string): Promise<CrudResult<string>> {
  return send("PUT", remarkPath(studentId, termId, type, examId), { body }, remarkBody);
}

export function saveLiveAttendance(examId: string, armId: string, studentId: string, present: number): Promise<CrudResult<LiveAttendance>> {
  return send("PUT", "erp/results/attendance", { exam_id: examId, class_arm_id: armId, rows: [{ student_id: studentId, present }] }, (data) => {
    const items = rec(data).items;
    const item = Array.isArray(items) ? rec(items.find((value) => rec(value).student_id === studentId)) : null;
    const total = wholeOrNull(item?.total);
    return item && total !== null ? { present: wholeOrNull(item.present), absent: wholeOrNull(item.absent), total } : null;
  });
}
