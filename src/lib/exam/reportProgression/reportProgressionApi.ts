import type { QueryClient } from "@tanstack/react-query";
import type { CrudResult } from "@/lib/setup/crudTypes";
import { examSender, examUsesMock, getEntryOptions, walkLive } from "@/lib/exam/examApi";
import { liveArmsForSlot, type LiveArm } from "@/lib/exam/liveArmScope";
import type { AssessmentMode } from "@/lib/setup/assessmentConfiguration/assessmentStructure";
import { studentEntryQueryKeys } from "@/lib/exam/reportProgression/studentEntryApi";
import type { CommentGradeRole, CommentRole, ProgressionSection, ProgressionSectionKey } from "@/lib/exam/reportProgression/studentEntryApi";
import { studentTraitsQueryKeys } from "@/lib/exam/reportProgression/studentTraitsApi";
import { sendToParentQueryKeys } from "@/lib/exam/reportProgression/sendToParentApi";

/** Landing + class / arm view reads — EXAM_LIVE.rpProgress. */
const progressSend = examSender("rpProgress");
/** Publish / Unpublish / Stamp — EXAM_LIVE.rpPublish. */
const publishSend = examSender("rpPublish");

/**
 * REPORT PROGRESSION — Stage 1: the publish surface (Academics › Exam ›
 * Report Progression). Same transport as the rest of Exam; the reads ride
 * EXAM_LIVE.rpProgress, the publish actions EXAM_LIVE.rpPublish (the
 * dev-bypass guard applies).
 *
 * A report is per student × term × POINT: "ca" (the CA / Half-Term report;
 * British: the term's A point, Progress) or "exam" (the Exam / End-of-Term
 * report; British: B, Full). Publish / stamp state is kept per point.
 *
 * COMPLETENESS (§7.30) is BACKEND-OWNED, computed on read, and
 * TEMPLATE + POINT driven and SECTION-WEIGHTED (Stage 2), so no one kind
 * of item dominates (traits won't swamp the bar once Stage 3 lands):
 *   sections (each filled ÷ required):
 *     scores     — each subject the student takes (not NE) that the row
 *                  covers; filled when its result for the point is
 *                  complete (status "ready").
 *     comments   — each comment entered at this point (report_fields,
 *                  studentEntryApi.ts: the template's own plus, General,
 *                  the heads' comments on both points); filled = non-empty
 *                  term_remark for the point.
 *                  British: each graded comment (Form Tutor / Boarding
 *                  House) also needs its grade — one more slot each.
 *     attendance — only where the template has attendance; filled =
 *                  present recorded.
 *     traits     — General Exam point only: each Psychomotor and
 *                  Affective trait rated (never at the CA point; British
 *                  student-wise domains join with Stage 3).
 *   progression_percent = round(Σ weight × filled ÷ required ÷ Σ weight)
 *   over the sections that have anything required — weights
 *   PROGRESSION_SECTION_WEIGHTS (scores 60, comments 20, attendance 10,
 *   traits 10; FLAGGED, tune with Matthew). A subject-scoped row is
 *   scores only. filled / required stay the raw slot counts.
 *   `missing` lists what's still unpopulated (the publish warning shows it).
 *   The class card's percent = the mean of its students' percents.
 *
 * PROPOSED REST contract (names are proposals — reconcile with Muntajir):
 *
 *   GET /api/v1/erp/report-progression/classes?academic_year_id=&term_id=&point=ca|exam
 *     -> { academic_year_id, years, terms, term_id, point, full_scope,
 *          items: [{ class_id, class_name, school_type_name|null,
 *                    assessment_mode, student_count, subject_count,
 *                    filled, required, progression_percent }] }
 *     Classes in the caller's scope, school order.
 *
 *   GET /api/v1/erp/report-progression/classes/:class_id?term_id=&point=&status=all|published|unpublished
 *     -> { class_id, class_name, school_type_name, assessment_mode,
 *          academic_year_id, term_id, term_name, point, years, terms,
 *          classes: [{ id, name }],   (the class filter's options)
 *          items: [ProgressionStudent] }
 *     The class's students for the term, cut to the caller's standard
 *     effective_scope (the same resolver as Results / marks entry):
 *       admin → all; HOD / sectional head → the roll-up of their classes;
 *       class teacher / form tutor → every student in their arm;
 *       subject teacher → only the students they teach, by SUBJECT SET
 *       where the assignment names one, and only their subject(s) — the
 *       row's filled / required / missing count those subjects only (no
 *       traits / remarks: those are the class teacher's).
 *     A caller can hold different roles per arm (a form tutor of 1 A who
 *     teaches English in 1 B gets all of 1 A + 1 B's English takers).
 *     can_manage (per row, and any-row on the class) = a full-report
 *     role on that arm; Publish / Unpublish / Stamp / Send and the
 *     comments are never available on a subject-only row, regardless of
 *     the exam.report_progression.* credentials (403 FORBIDDEN).
 *     A class is bounded (≈ tens of students), so no paging — FLAGGED.
 *
 *   MOCK ONLY (the deployed backend acts per report card — see LIVE
 *   PUBLISH at the end of this file):
 *   POST /api/v1/erp/report-progression/publish    body { term_id, point, student_ids[] }
 *   POST /api/v1/erp/report-progression/unpublish  body { term_id, point, student_ids[] }
 *   POST /api/v1/erp/report-progression/stamp      body { term_id, point, student_ids[] }
 *     -> { items: [ProgressionStudent] } (the updated rows)
 *     Publishing is NEVER gated by completeness (the screen warns first).
 *     Publish stamps published_at (the row's Time Stamp) and, once the
 *     DEC-008 PDF job exists, a pdf_file_id / pdf_url. Unpublish clears
 *     both. Stamp sets the stamped flag (the digital stamp renders by the
 *     principal's signature on the report).
 *     403 OUT_OF_SCOPE / FORBIDDEN (missing exam.report_progression.publish
 *     or .stamp), 422 VALIDATION_ERROR (unknown student / point).
 */

export const PROGRESSION_POINTS = ["ca", "exam"] as const;
export type ProgressionPoint = (typeof PROGRESSION_POINTS)[number];

export const PUBLISH_STATUS_FILTERS = ["all", "published", "unpublished"] as const;
export type PublishStatusFilter = (typeof PUBLISH_STATUS_FILTERS)[number];

/** What a report still lacks. subject: label = the subject; psychomotor / affective: count = unrated traits; remark: role = the comment as the template labels it. */
export type MissingItem =
  | { kind: "subject"; label: string }
  | { kind: "psychomotor" | "affective"; count: number }
  | { kind: "remark"; role: CommentRole }
  /** British: a graded comment's grade (Form Tutor / Boarding House) not given. */
  | { kind: "grade"; role: CommentGradeRole }
  | { kind: "attendance" }
  /** Live: the backend's own label for a non-subject item (shown as sent). */
  | { kind: "text"; label: string };

export type ProgressionActor = { staff_id: string | null; name: string | null };

/** Who did what last on this report (entry, traits, publish, stamp). by.name null = a school admin. */
export type ProgressionActivity = {
  /** null = not said (live: the backend sends only when and who). */
  kind: "marks" | "traits" | "comments" | "published" | "unpublished" | "stamped" | null;
  at: string;
  by: ProgressionActor | null;
};

export type ProgressionStudent = {
  student_id: string;
  student_name: string;
  admission_no: string;
  photo_url: string | null;
  class_arm_id: string;
  arm_name: string;
  filled: number;
  required: number;
  progression_percent: number;
  missing: MissingItem[];
  latest_activity: ProgressionActivity | null;
  /** null = not published. at = the publish date (the Time Stamp column). */
  published: { at: string; by: ProgressionActor | null } | null;
  /** at null = not said (live sends only a stamped flag). */
  stamped: { at: string | null; by: ProgressionActor | null } | null;
  /** The published PDF (DEC-008 backend job). null until that exists — View PDF falls back to the on-screen report. */
  pdf_file_id: string | null;
  pdf_url: string | null;
  /** The caller holds a full-report role on this student's arm (may publish / stamp it). false = subject-scoped row. */
  can_manage: boolean;
  /** The subjects this row is scoped to; null = the whole report. */
  visible_subject_ids: string[] | null;
  /** Live only: the row's report card (publish / stamp act on it) — null = none generated yet. */
  report_card_id?: string | null;
  /** Live only: the backend's derived View PDF flag (published AND a PDF) — read, never re-derived. */
  view_pdf?: boolean;
};

type YearOption = { id: string; name: string; is_current: boolean };
type TermOption = { id: string; name: string };

export type ProgressionClassCard = {
  class_id: string;
  class_name: string;
  school_type_name: string | null;
  assessment_mode: AssessmentMode;
  student_count: number;
  subject_count: number;
  filled: number;
  required: number;
  progression_percent: number;
};

export type ProgressionClasses = {
  academic_year_id: string;
  years: YearOption[];
  terms: TermOption[];
  term_id: string;
  point: ProgressionPoint;
  full_scope: boolean;
  items: ProgressionClassCard[];
};

export type ClassProgression = {
  class_id: string;
  class_name: string;
  school_type_name: string | null;
  /** Live only: the class's School Type id (its result template drives View Details' comment slots). */
  school_type_id?: string | null;
  assessment_mode: AssessmentMode;
  academic_year_id: string;
  years: YearOption[];
  terms: TermOption[];
  term_id: string;
  term_name: string;
  point: ProgressionPoint;
  classes: Array<{ id: string; name: string }>;
  /** Any row is manageable (shows the report-management actions). */
  can_manage: boolean;
  /** Any row is limited to the caller's subject(s). */
  subject_scoped: boolean;
  items: ProgressionStudent[];
  /** Live (per-arm) view only: the arm shown and the arms in scope (the class / arm filter). */
  arm?: LiveArm;
  arms?: LiveArm[];
  /** Live: the shown class term's slot (First / Second / Third) — the landing's term filter. */
  slot?: string;
};

export type ProgressionAction = "publish" | "unpublish" | "stamp";

/** rpProgress' own key namespace (landing + class / arm view). */
export const reportProgressionQueryKeys = {
  all: ["exam", "rp-progress"] as const,
  classes: (yearId: string, termId: string, point: ProgressionPoint) => ["exam", "rp-progress", "classes", yearId, termId, point] as const,
  classView: (classId: string, termId: string, point: ProgressionPoint, status: PublishStatusFilter) =>
    ["exam", "rp-progress", "class", classId, termId, point, status] as const,
};

/**
 * Refresh every Report Progression read (progress, entry, traits, send) —
 * what invalidating the one shared ["exam", "report-progression"] key did
 * before the flags were split.
 */
export function invalidateReportProgression(queryClient: QueryClient): void {
  for (const queryKey of [reportProgressionQueryKeys.all, studentEntryQueryKeys.all, studentTraitsQueryKeys.all, sendToParentQueryKeys.all]) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

/** Each completeness section's share of the bar (see COMPLETENESS above). FLAGGED: proposed weights. */
export const PROGRESSION_SECTION_WEIGHTS: Record<ProgressionSectionKey, number> = { scores: 60, comments: 20, attendance: 10, traits: 10 };

/** Section-weighted percent, 0–100: sections with nothing required drop out (0 when none apply). */
export function weightedProgressionPercent(sections: ProgressionSection[]): number {
  const applicable = sections.filter((section) => section.required > 0);
  const weight = applicable.reduce((total, section) => total + section.weight, 0);
  if (weight === 0) return 0;
  const score = applicable.reduce((total, section) => total + section.weight * (section.filled / section.required), 0);
  return Math.round((score / weight) * 100);
}

/** Percent of required slots filled, 0–100 (0 when nothing is required). */
export function progressionPercent(filled: number, required: number): number {
  return required > 0 ? Math.round((filled / required) * 100) : 0;
}

export function isProgressionPoint(value: string | null | undefined): value is ProgressionPoint {
  return (PROGRESSION_POINTS as readonly string[]).includes(value ?? "");
}

export function isPublishStatusFilter(value: string | null | undefined): value is PublishStatusFilter {
  return (PUBLISH_STATUS_FILTERS as readonly string[]).includes(value ?? "");
}

/** The report variant a point produces (General CA → progress; Exam → full; British A/B likewise). */
export function variantOfPoint(point: ProgressionPoint): "progress" | "full" {
  return point === "ca" ? "progress" : "full";
}

// ---------------------------------------------------------------------------
// Wire readers (structural only)
// ---------------------------------------------------------------------------

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function classesFromWire(value: unknown): ProgressionClasses | null {
  const r = rec(value);
  return Array.isArray(r.items) && typeof r.term_id === "string" ? (r as unknown as ProgressionClasses) : null;
}

function classViewFromWire(value: unknown): ClassProgression | null {
  const r = rec(value);
  return Array.isArray(r.items) && typeof r.class_id === "string" ? (r as unknown as ClassProgression) : null;
}

function rowsFromWire(value: unknown): ProgressionStudent[] | null {
  const r = rec(value);
  return Array.isArray(r.items) ? (r.items as ProgressionStudent[]) : null;
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

export function getProgressionClasses(yearId: string, termId: string, point: ProgressionPoint): Promise<CrudResult<ProgressionClasses>> {
  const query = new URLSearchParams({ point });
  if (yearId) query.set("academic_year_id", yearId);
  if (termId) query.set("term_id", termId);
  return progressSend("GET", `erp/report-progression/classes?${query}`, undefined, classesFromWire);
}

/**
 * The class-level list (mock contract). `domain`: the class view reads it on
 * rpProgress; the student entry's "search student" jump on rpStudentEntry,
 * so it stays with the entry while that flag is off.
 */
export function getClassProgression(
  classId: string,
  termId: string,
  point: ProgressionPoint,
  status: PublishStatusFilter,
  domain: "rpProgress" | "rpStudentEntry" = "rpProgress",
): Promise<CrudResult<ClassProgression>> {
  const query = new URLSearchParams({ point, status });
  if (termId) query.set("term_id", termId);
  return examSender(domain)("GET", `erp/report-progression/classes/${encodeURIComponent(classId)}?${query}`, undefined, classViewFromWire);
}

export function runProgressionAction(
  action: ProgressionAction,
  input: { term_id: string; point: ProgressionPoint; student_ids: string[] },
): Promise<CrudResult<ProgressionStudent[]>> {
  return publishSend("POST", `erp/report-progression/${action}`, input, rowsFromWire);
}

/**
 * MOCK View PDF: the mock's pdf_url when it has one, else null = show the
 * on-screen report render as the stand-in. Live rows never use this:
 * livePdfFileId + getFileDownloadUrl, with no on-screen fallback.
 */
export function publishedPdfUrl(row: ProgressionStudent): string | null {
  return row.published && row.pdf_url ? row.pdf_url : null;
}

// ---------------------------------------------------------------------------
// LIVE (EXAM_LIVE.rpProgress) — deployed backend 9b2f4ea
// (src/modules/report-progression, read via gh 2026-12-08). READ only.
//
//   PER ARM: completeness (and positions) are per class arm — arms are
//   never merged into a class-wide list. The landing groups arm cards
//   under their class for navigation only.
//
//   GET erp/report-progression/class-cards?variant=progress|full
//       &academic_year_id=&class_id=&term_id=(class term)&page&limit(≤200)
//     -> { items: [{ class_id, class_name, class_arm_id, class_arm_name,
//          term_id, exam_id, variant, assessment_mode,
//          completeness_percent, completeness: { percent, complete } }],
//          total, page, limit, has_more, note }
//     One card per arm; the percent = the mean of the arm's students'.
//     Arms the caller can't read (403) or with no active exam (404) are
//     skipped server-side. No counts, years, terms or scope — the cards are
//     built from entry-options (liveArmScope.ts) and this only adds the %.
//     Called once PER CLASS (class_id + its class term) so one class
//     failing (e.g. a British arm erroring) never sinks the whole list.
//
//   GET erp/report-progression/:class_arm_id/students?term_id=&variant=&exam_id=&page&limit(≤200)
//     -> { class_arm_id, term_id, exam_id, variant, assessment_mode,
//          items: [{ student_id, name, seat_no, completeness_percent,
//            completeness: { percent, complete, filled, total,
//              missing: [{ field, label, subject_id, subject_name }],
//              sections: { scores, comments, attendance, traits } },
//            latest_activity_at (Postgres text timestamp), latest_activity_by
//            (staff name | null), attendance, remarks, signatures (ARRAY here),
//            report_card: { id, status, variant, published_at, stamped,
//              pdf_file_id, view_pdf } | null }],
//          total, page, limit, has_more, note }
//     No status filter (published / unpublished is filtered on screen), no
//     admission_no / photo / can_manage (the API's 403 is the gate).
//
//   point -> variant: variantOfPoint (ca -> progress, exam -> full). No
//   exam_id is sent: the backend resolves the term's latest active exam
//   and reads the whole term (FLAGGED — the % is the backend's, display only).
// ---------------------------------------------------------------------------

/** Whether the landing + arm view read the deployed backend. */
export function rpProgressLive(): boolean {
  return !examUsesMock("rpProgress");
}

/** A live landing card: one arm, its class term for the slot, and the backend's percent (null = not available). */
export type ProgressionArmCard = LiveArm & { progression_percent: number | null; complete: boolean | null };

export type ProgressionArms = {
  academic_year_id: string;
  years: YearOption[];
  /** Term slots (First / Second / Third). */
  terms: TermOption[];
  /** The chosen slot. */
  term_id: string;
  full_scope: boolean;
  items: ProgressionArmCard[];
  /** Classes whose progression read failed — their cards show no percent. */
  unavailable_class_ids: string[];
};

export const liveProgressionQueryKeys = {
  arms: (yearId: string, slot: string, point: ProgressionPoint) => ["exam", "rp-progress", "arms", yearId, slot, point] as const,
  arm: (yearId: string, armId: string, termId: string, point: ProgressionPoint) => ["exam", "rp-progress", "arm", yearId, armId, termId, point] as const,
};

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function percentOf(value: unknown): number | null {
  const n = num(value);
  return n === null ? null : Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * A wire timestamp as ISO, or null. latest_activity_at is Postgres
 * `::text` ("2026-12-08 10:11:12.123456+00"), which Date can't parse in
 * every browser: space -> T, fraction cut to ms, "+00" -> "+00:00".
 */
export function isoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = value
    .trim()
    .replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T")
    .replace(/(\.\d{3})\d+/, "$1")
    .replace(/(:\d{2}(?:\.\d+)?[+-]\d{2})$/, "$1:00");
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

type LiveClassCard = { class_arm_id: string; term_id: string; percent: number | null; complete: boolean | null };

function liveClassCardFromWire(value: unknown): LiveClassCard {
  const r = rec(value);
  const completeness = rec(r.completeness);
  return {
    class_arm_id: text(r.class_arm_id),
    term_id: text(r.term_id),
    percent: percentOf(r.completeness_percent ?? completeness.percent),
    complete: typeof completeness.complete === "boolean" ? completeness.complete : null,
  };
}

/** The landing's per-arm cards: entry-options' arms for the slot + each class's class-cards percent. */
export async function getProgressionArms(yearId: string, slotId: string, point: ProgressionPoint): Promise<CrudResult<ProgressionArms>> {
  const options = await getEntryOptions(yearId || null, "rpProgress");
  if (!options.ok) return options;
  const { academic_year_id, years, full_scope } = options.data;
  const { slots, slot, arms } = liveArmsForSlot(options.data, slotId);

  const classTerms = new Map<string, string>();
  for (const arm of arms) classTerms.set(arm.class_id, arm.term_id);
  const variant = variantOfPoint(point);
  const reads = await Promise.all(
    Array.from(classTerms, async ([classId, termId]) => {
      const query = new URLSearchParams({ variant, academic_year_id, class_id: classId, term_id: termId });
      return { classId, result: await walkLive("rpProgress", `erp/report-progression/class-cards?${query}`, liveClassCardFromWire) };
    }),
  );

  const percents = new Map<string, LiveClassCard>();
  const unavailable: string[] = [];
  for (const { classId, result } of reads) {
    if (!result.ok) {
      unavailable.push(classId);
      continue;
    }
    for (const card of result.data) percents.set(`${card.class_arm_id}:${card.term_id}`, card);
  }
  const items: ProgressionArmCard[] = arms.map((arm) => {
    const card = percents.get(`${arm.class_arm_id}:${arm.term_id}`);
    return { ...arm, progression_percent: card?.percent ?? null, complete: card?.complete ?? null };
  });
  return { ok: true, data: { academic_year_id, years, terms: slots, term_id: slot, full_scope, items, unavailable_class_ids: unavailable } };
}

function liveMissingFromWire(value: unknown): MissingItem | null {
  const r = rec(value);
  const subject = text(r.subject_name);
  if (text(r.subject_id) || subject) return { kind: "subject", label: subject || text(r.label) };
  const label = text(r.label) || text(r.field);
  return label ? { kind: "text", label } : null;
}

/** One live arm-view row, in the screen's shape. Counts and labels come as sent; nothing is recomputed. */
export function liveProgressionRowFromWire(value: unknown, arm: LiveArm): ProgressionStudent | null {
  const r = rec(value);
  const studentId = text(r.student_id);
  if (!studentId) return null;
  const completeness = rec(r.completeness);
  const card = r.report_card && typeof r.report_card === "object" ? rec(r.report_card) : null;
  const activityAt = isoTimestamp(r.latest_activity_at);
  const activityBy = text(r.latest_activity_by).trim();
  const publishedAt = card && card.status === "published" ? isoTimestamp(card.published_at) : null;
  return {
    student_id: studentId,
    student_name: text(r.name),
    // No admission_no on the wire — the seat number stands in (as on live View Results).
    admission_no: text(r.seat_no),
    photo_url: null,
    class_arm_id: arm.class_arm_id,
    arm_name: arm.arm_name,
    filled: num(completeness.filled) ?? 0,
    required: num(completeness.total) ?? 0,
    progression_percent: percentOf(r.completeness_percent ?? completeness.percent) ?? 0,
    missing: (Array.isArray(completeness.missing) ? completeness.missing : []).map(liveMissingFromWire).filter((item): item is MissingItem => item !== null),
    latest_activity: activityAt ? { kind: null, at: activityAt, by: activityBy ? { staff_id: null, name: activityBy } : null } : null,
    published: publishedAt ? { at: publishedAt, by: null } : null,
    stamped: card?.stamped === true ? { at: null, by: null } : null,
    pdf_file_id: card && typeof card.pdf_file_id === "string" ? card.pdf_file_id : null,
    pdf_url: null,
    // Live rows carry no scope flag: the API's 403 gates report management.
    can_manage: true,
    visible_subject_ids: null,
    report_card_id: card && typeof card.id === "string" ? card.id : null,
    view_pdf: card?.view_pdf === true,
  };
}

/**
 * One ARM's students (never a class-wide merge), in the class view's
 * shape. The scope (class, arm, the class's terms) comes from
 * entry-options; `termId` = the class term (defaults to the arm's first).
 * The status filter is applied on screen. 403 when the arm isn't in scope.
 */
export async function getArmProgression(yearId: string, armId: string, termId: string, point: ProgressionPoint): Promise<CrudResult<ClassProgression>> {
  const options = await getEntryOptions(yearId || null, "rpProgress");
  if (!options.ok) return options;
  const { academic_year_id, years, classes } = options.data;
  const cls = classes.find((item) => item.arms.some((arm) => arm.id === armId));
  const armOption = cls?.arms.find((arm) => arm.id === armId);
  if (!cls || !armOption) return { ok: false, kind: "forbidden" };
  const slotOf = (item: { name: string; term_type?: string }) => item.term_type || item.name;
  const ownTerms = options.data.terms.filter((item) => item.class_id === cls.id);
  // termId may be another class's term (switching arm across classes): keep its slot.
  const asked = options.data.terms.find((item) => item.id === termId);
  const term = ownTerms.find((item) => item.id === termId) ?? (asked ? ownTerms.find((item) => slotOf(item) === slotOf(asked)) : undefined) ?? ownTerms[0];
  if (!term) return { ok: false, kind: "conflict" };
  const classTerms = ownTerms.map((item) => ({ id: item.id, name: item.name }));

  const arms: LiveArm[] = classes.flatMap((item) =>
    item.arms.map((arm) => ({
      class_id: item.id,
      class_name: item.name,
      class_arm_id: arm.id,
      arm_name: arm.name,
      assessment_mode: item.assessment_mode ?? "component_based",
      // Each arm's own class term is resolved when it is opened.
      term_id: "",
      term_name: "",
    })),
  );
  const arm: LiveArm = {
    class_id: cls.id,
    class_name: cls.name,
    class_arm_id: armOption.id,
    arm_name: armOption.name,
    assessment_mode: cls.assessment_mode ?? "component_based",
    term_id: term.id,
    term_name: term.name,
  };

  const query = new URLSearchParams({ term_id: term.id, variant: variantOfPoint(point) });
  const rows = await walkLive("rpProgress", `erp/report-progression/${encodeURIComponent(armId)}/students?${query}`, (item) => liveProgressionRowFromWire(item, arm));
  if (!rows.ok) return rows;
  return {
    ok: true,
    data: {
      class_id: cls.id,
      class_name: cls.name,
      school_type_name: null,
      school_type_id: cls.school_type_id ?? null,
      assessment_mode: arm.assessment_mode,
      academic_year_id,
      years,
      terms: classTerms,
      term_id: term.id,
      term_name: term.name,
      point,
      classes: [],
      can_manage: true,
      subject_scoped: false,
      items: rows.data.filter((row): row is ProgressionStudent => row !== null),
      arm,
      arms,
      slot: slotOf(term),
    },
  };
}

/** Live: published / unpublished is filtered on screen (the API has no status filter). */
export function filterByPublishStatus(rows: ProgressionStudent[], status: PublishStatusFilter): ProgressionStudent[] {
  if (status === "published") return rows.filter((row) => !!row.published);
  if (status === "unpublished") return rows.filter((row) => !row.published);
  return rows;
}

// ---------------------------------------------------------------------------
// LIVE PUBLISH (EXAM_LIVE.rpPublish) — deployed backend main 5e5bd0a
// (src/modules/report-cards, report-progression, files; read via gh
// 2026-12-09). Per REPORT CARD, never the mock's student_ids batch.
//
//   POST erp/report-cards/generate { class_arm_id, term_id, variant, student_id }
//     -> { items: [report_card], job: null, … }  WITH student_id it runs
//     now (and renders a draft PDF). WITHOUT one it queues a class job
//     (poll GET erp/report-cards/jobs/:id) — NOT used here: a publish
//     generates per student, and Publish All goes to publish-all.
//     Role gate only (examinations.manage).
//   POST erp/report-cards/:id/publish    exam.report_progression.publish
//     Renders the PDF in the request (REPORT_PDF_RENDERER: chromium worker
//     or the helvetica fallback), uploads it (files, purpose report_card),
//     sets status published + published_at + pdf_file_id. A render or
//     upload failure fails the call (nothing is published).
//   POST erp/report-cards/:id/unpublish  exam.report_progression.publish
//     status ready, published_at NULL; pdf_file_id kept (view_pdf false).
//   POST erp/report-cards/:id/stamp      exam.report_progression.stamp
//     stamped true; re-renders when the content changes (new pdf_file_id);
//     published_at unchanged.
//     -> each: report_card { id, status, published_at, stamped,
//        pdf_file_id, view_pdf, … }  (view_pdf = published AND a PDF)
//   POST erp/report-cards/publish-all { class_arm_id, term_id, variant, exam_id? }
//     -> { items, published, already_published,
//          errors: [{ student_id, name, code, message }], variant, note }
//     The whole arm; generates first where a student has no card / PDF.
//     Per-student failures come back in errors (the call itself is 200).
//   GET erp/files/:id/download-url -> { url, expires_in_seconds, expires_at }
//     A short-lived signed URL (S3, Content-Disposition: attachment — the
//     browser downloads the file rather than showing it inline). 503
//     STORAGE_NOT_CONFIGURED when the tenant has no file storage.
//
// No exam_id is sent (as on the arm read): the backend resolves the
// term's latest active exam for both.
// ---------------------------------------------------------------------------

/** Whether Publish / Unpublish / Stamp / View PDF talk to the deployed backend. */
export function rpPublishLive(): boolean {
  return !examUsesMock("rpPublish");
}

/** The arm + class term + point a live action acts in. */
export type LivePublishScope = { class_arm_id: string; term_id: string; point: ProgressionPoint };

export type LiveReportCard = { id: string; status: string; published_at: string | null; stamped: boolean; pdf_file_id: string | null; view_pdf: boolean };

type Failure = Exclude<CrudResult<unknown>, { ok: true }>;

/** A live bulk / single action: who went through, and who didn't (with the backend's reason). */
export type LiveActionOutcome = {
  done: string[];
  failed: Array<{ student_id: string; name: string; result: Failure }>;
};

export type PublishAllOutcome = {
  published: number;
  already_published: number;
  errors: Array<{ student_id: string; name: string; message: string }>;
};

function liveCardFromWire(value: unknown): LiveReportCard | null {
  const r = rec(value);
  const id = text(r.id);
  if (!id) return null;
  return {
    id,
    status: text(r.status),
    published_at: isoTimestamp(r.published_at),
    stamped: r.stamped === true,
    pdf_file_id: typeof r.pdf_file_id === "string" && r.pdf_file_id ? r.pdf_file_id : null,
    view_pdf: r.view_pdf === true,
  };
}

/** Generate one student's card now (student_id = immediate, never the queued job); the new card's id. */
export function generateLiveReportCard(scope: LivePublishScope, studentId: string): Promise<CrudResult<string>> {
  const body = { class_arm_id: scope.class_arm_id, term_id: scope.term_id, variant: variantOfPoint(scope.point), student_id: studentId };
  return publishSend("POST", "erp/report-cards/generate", body, (data) => {
    const items = rec(data).items;
    return (Array.isArray(items) ? liveCardFromWire(items[0])?.id : null) ?? null;
  });
}

export function runLiveCardAction(action: ProgressionAction, cardId: string): Promise<CrudResult<LiveReportCard>> {
  return publishSend("POST", `erp/report-cards/${encodeURIComponent(cardId)}/${action}`, {}, liveCardFromWire);
}

/**
 * One action over the given rows, ONE STUDENT AT A TIME (each publish /
 * stamp renders a PDF on the backend). A row with no card yet is
 * generated first (publish / stamp; unpublish needs a card). Every
 * student is attempted; failures are reported per student.
 */
export async function runLiveProgressionAction(
  action: ProgressionAction,
  rows: ProgressionStudent[],
  scope: LivePublishScope,
  onProgress?: (done: number) => void,
): Promise<LiveActionOutcome> {
  const outcome: LiveActionOutcome = { done: [], failed: [] };
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    let cardId = row.report_card_id ?? null;
    let failure: Failure | null = null;
    if (!cardId && action !== "unpublish") {
      const generated = await generateLiveReportCard(scope, row.student_id);
      if (generated.ok) cardId = generated.data;
      else failure = generated;
    }
    if (cardId) {
      const result = await runLiveCardAction(action, cardId);
      if (!result.ok) failure = result;
    } else if (!failure) {
      failure = { ok: false, kind: "conflict" };
    }
    if (failure) outcome.failed.push({ student_id: row.student_id, name: row.student_name, result: failure });
    else outcome.done.push(row.student_id);
    onProgress?.(index + 1);
  }
  return outcome;
}

/** Publish the whole arm (backend generates where needed); per-student errors come back in the body. */
export function publishAllLive(scope: LivePublishScope): Promise<CrudResult<PublishAllOutcome>> {
  const body = { class_arm_id: scope.class_arm_id, term_id: scope.term_id, variant: variantOfPoint(scope.point) };
  return publishSend("POST", "erp/report-cards/publish-all", body, (data) => {
    const r = rec(data);
    return {
      published: num(r.published) ?? 0,
      already_published: num(r.already_published) ?? 0,
      errors: (Array.isArray(r.errors) ? r.errors : []).map((item) => {
        const e = rec(item);
        return { student_id: text(e.student_id), name: text(e.name), message: text(e.message) || text(e.code) };
      }),
    };
  });
}

/** The live row's rendered PDF file, only when the backend says it may be viewed (view_pdf). */
export function livePdfFileId(row: ProgressionStudent): string | null {
  return row.view_pdf && row.pdf_file_id ? row.pdf_file_id : null;
}

/**
 * A short-lived signed URL for a stored file (the rendered report-card PDF).
 * disposition (backend 039184d, stored PDFs only): "inline" opens in a browser
 * tab (View PDF); "attachment" — the backend default — downloads it.
 */
export function getFileDownloadUrl(fileId: string, disposition: "inline" | "attachment" = "attachment"): Promise<CrudResult<string>> {
  const query = disposition === "inline" ? "?disposition=inline" : "";
  return publishSend("GET", `erp/files/${encodeURIComponent(fileId)}/download-url${query}`, undefined, (data) => {
    const url = text(rec(data).url);
    return url || null;
  });
}
