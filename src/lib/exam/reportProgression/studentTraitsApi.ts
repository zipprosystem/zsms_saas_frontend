import type { CrudResult } from "@/lib/setup/crudTypes";
import { examSender, examUsesMock, walkLive } from "@/lib/exam/examApi";
import { TRAIT_MASTER_ENDPOINTS, type TraitMasterKind } from "@/lib/setup/assessmentConfiguration/traitMastersApi";

/** Psychomotor / Affective — its own domain, EXAM_LIVE.rpTraits. */
const examSend = examSender("rpTraits");

/**
 * REPORT PROGRESSION — Psychomotor Skill / Affective Domain ratings,
 * student-wise (Figma 2499:352523 / 2499:352196). One modal per kind on the
 * student entry (View Details), GENERAL classes, EXAM point only. British
 * comment grades (domain form_tutor / house) are NOT wired here.
 *
 * The modal reads one StudentTraitEntry (below): the skills to rate, the
 * General Progress Grade scale (the columns) and the student's saved
 * ratings. Where it comes from depends on EXAM_LIVE.rpTraits:
 *
 * LIVE — deployed backend (src/modules/trait-assessments, psychomotor-skills,
 * affective-traits, progress-grades; read via gh at main 5e5bd0a,
 * 2026-12-09). The backend has no composed read: GET /traits returns only
 * the saved rows, so the entry is COMPOSED CLIENT-SIDE from three reads:
 *   GET erp/psychomotor-skills | erp/affective-traits?school_type_id=
 *     paged { items, total, page, limit ≤ 200, has_more } — walked.
 *     item { id, name, school_type_id (null = every School Type),
 *            display_order, is_active, description, rating_scale_id, … }
 *     The filter returns the type's skills AND the null-type ones; we keep
 *     active ones of the class's type (or null), ordered display_order, name.
 *   GET erp/progress-grades?scale_kind=general   (paged, walked)
 *     item { id, name, value (integer RANK — sort key only, not a label),
 *            scale_kind, hide_in_report, descriptors: [{ domain, text }] }
 *     Columns show the NAME, ordered by value ascending. Hidden-on-report
 *     levels still count for entry.
 *   GET erp/traits?student_id&term_id (class term)&scope=student&domain=<kind>
 *     -> { items: [{ domain, skill_id, progress_grade_id, rating_code,
 *          comment, … }] }   joined on skill_id. A row with no skill_id is
 *     a legacy whole-domain rating: not mapped to skills, flagged instead
 *     (until a skill is rated, the backend counts it as every skill rated).
 *     A saved progress_grade_id that isn't on the scale reads as unrated.
 * WRITE: ONE skill per call —
 *   PUT erp/traits?student_id&term_id&scope=student&domain=<kind>&skill_id
 *     body { progress_grade_id | null }  -> the saved row.
 *   Each changed skill reports its own outcome (a save can partly fail).
 *   No frontend gate: the API answers 403 FORBIDDEN unless the caller is an
 *   admin, has examinations.manage, or is the arm's class teacher; 422 when
 *   the skill doesn't apply to the class's School Type; 404
 *   PROGRESS_GRADE_NOT_FOUND / PSYCHOMOTOR_SKILL_NOT_FOUND / …
 *
 * MOCK (DEV_AUTH_BYPASS, or the flag off) — the mock-only composed route
 * (reportProgressionMock.ts), which the mock student entry still uses:
 *   GET erp/report-progression/students/:id/traits?term_id&kind -> StudentTraitEntry
 *   PUT  same path, body { term_id, kind, ratings: { key: id | null } }
 * It does not exist on the backend and is never called live.
 *
 * Completeness: the ratings feed the Exam point's "traits" section.
 */

export type StudentTraitKind = TraitMasterKind;

/** key: the skill id (live) / the mock's trait key. */
export type TraitRatingItem = { key: string; label: string; progress_grade_id: string | null };

/** A General Progress Grade level: value = the column heading, label = its full name. */
export type TraitScaleLevel = { id: string; value: string; label: string };

export type StudentTraitEntry = {
  student: { id: string; name: string; photo_url: string | null };
  class_name: string;
  arm_name: string;
  term_id: string;
  kind: StudentTraitKind;
  items: TraitRatingItem[];
  rating_scale: TraitScaleLevel[];
  editable: boolean;
  updated_at: string | null;
  /** Live: a whole-domain rating (no skill) exists for this student and term (the mock never has one). */
  legacy_rating?: boolean;
};

/** What the live entry knows that the composed read needs (the class's School Type + the header). */
export type LiveTraitContext = {
  schoolTypeId: string | null;
  studentName: string;
  className: string;
  armName: string;
};

/** The outcome of one save: which keys saved, which failed (and why). */
export type TraitSaveOutcome = {
  saved: string[];
  failed: Array<{ key: string; result: CrudResult<unknown> }>;
  /** The mock answers the whole entry; live answers per row (null — refetch). */
  entry: StudentTraitEntry | null;
};

/** rpTraits' own key namespace. */
export const studentTraitsQueryKeys = { all: ["exam", "rp-traits"] as const };

export const studentTraitsQueryKey = (studentId: string, termId: string, kind: StudentTraitKind) =>
  ["exam", "rp-traits", studentId, termId, kind] as const;

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : 0;
}

// ---------------------------------------------------------------------------
// Mock
// ---------------------------------------------------------------------------

function entryFromWire(value: unknown): StudentTraitEntry | null {
  const r = rec(value);
  const student = rec(r.student);
  if (typeof student.id !== "string" || !Array.isArray(r.items) || !Array.isArray(r.rating_scale)) return null;
  return {
    student: { id: student.id, name: text(student.name), photo_url: typeof student.photo_url === "string" ? student.photo_url : null },
    class_name: text(r.class_name),
    arm_name: text(r.arm_name),
    term_id: text(r.term_id),
    kind: r.kind === "affective" ? "affective" : "psychomotor",
    items: r.items.map(rec).filter((item) => typeof item.key === "string").map((item) => ({
      key: item.key as string,
      label: text(item.label),
      progress_grade_id: typeof item.progress_grade_id === "string" ? item.progress_grade_id : null,
    })),
    rating_scale: r.rating_scale.map(rec).filter((level) => typeof level.id === "string").map((level) => ({
      id: level.id as string,
      value: text(level.value),
      label: text(level.label),
    })),
    editable: r.editable === true,
    updated_at: typeof r.updated_at === "string" ? r.updated_at : null,
    legacy_rating: false,
  };
}

// ---------------------------------------------------------------------------
// Live readers
// ---------------------------------------------------------------------------

type LiveSkill = { id: string; name: string; school_type_id: string | null; display_order: number; is_active: boolean };
type LiveLevel = { id: string; name: string; value: number };
type LiveTraitRow = { skill_id: string | null; progress_grade_id: string | null; rating_code: string | null };

function skillFromWire(value: unknown): LiveSkill {
  const r = rec(value);
  return {
    id: text(r.id),
    name: text(r.name),
    school_type_id: typeof r.school_type_id === "string" && r.school_type_id ? r.school_type_id : null,
    display_order: num(r.display_order),
    is_active: r.is_active !== false,
  };
}

function levelFromWire(value: unknown): LiveLevel {
  const r = rec(value);
  return { id: text(r.id), name: text(r.name), value: num(r.value) };
}

function traitRowFromWire(value: unknown): LiveTraitRow {
  const r = rec(value);
  return {
    skill_id: typeof r.skill_id === "string" && r.skill_id ? r.skill_id : null,
    progress_grade_id: typeof r.progress_grade_id === "string" && r.progress_grade_id ? r.progress_grade_id : null,
    rating_code: typeof r.rating_code === "string" && r.rating_code ? r.rating_code : null,
  };
}

/** The class's skills for a kind: active, its School Type's or every type's (null), display_order then name. */
export async function listLiveTraitSkills(kind: StudentTraitKind, schoolTypeId: string | null): Promise<CrudResult<LiveSkill[]>> {
  const query = schoolTypeId ? `?${new URLSearchParams({ school_type_id: schoolTypeId })}` : "";
  const result = await walkLive("rpTraits", `${TRAIT_MASTER_ENDPOINTS[kind]}${query}`, skillFromWire);
  if (!result.ok) return result;
  const skills = result.data
    .filter((skill) => skill.id && skill.is_active && (skill.school_type_id === null || skill.school_type_id === schoolTypeId))
    .sort((a, b) => a.display_order - b.display_order || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id));
  return { ok: true, data: skills };
}

/** The General Progress Grade scale, by value (rank) ascending. */
export async function listLiveGeneralScale(): Promise<CrudResult<LiveLevel[]>> {
  const result = await walkLive("rpTraits", `erp/progress-grades?${new URLSearchParams({ scale_kind: "general" })}`, levelFromWire);
  if (!result.ok) return result;
  const levels = result.data
    .filter((level) => level.id)
    .sort((a, b) => a.value - b.value || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id));
  return { ok: true, data: levels };
}

function traitsPath(studentId: string, termId: string, kind: StudentTraitKind, skillId?: string): string {
  const query = new URLSearchParams({ student_id: studentId, term_id: termId, scope: "student", domain: kind });
  if (skillId) query.set("skill_id", skillId);
  return `erp/traits?${query}`;
}

function getLiveTraitRows(studentId: string, termId: string, kind: StudentTraitKind): Promise<CrudResult<LiveTraitRow[]>> {
  return examSend("GET", traitsPath(studentId, termId, kind), undefined, (data) => {
    const items = rec(data).items;
    return Array.isArray(items) ? items.map(traitRowFromWire) : null;
  });
}

async function getLiveEntry(studentId: string, termId: string, kind: StudentTraitKind, context: LiveTraitContext): Promise<CrudResult<StudentTraitEntry>> {
  const [skills, scale, rows] = await Promise.all([
    listLiveTraitSkills(kind, context.schoolTypeId),
    listLiveGeneralScale(),
    getLiveTraitRows(studentId, termId, kind),
  ]);
  if (!skills.ok) return skills;
  if (!scale.ok) return scale;
  if (!rows.ok) return rows;
  const levelIds = new Set(scale.data.map((level) => level.id));
  const ratingBySkill = new Map<string, string>();
  let legacy = false;
  for (const row of rows.data) {
    if (row.skill_id) {
      if (row.progress_grade_id && levelIds.has(row.progress_grade_id)) ratingBySkill.set(row.skill_id, row.progress_grade_id);
    } else if (row.progress_grade_id || row.rating_code) {
      legacy = true;
    }
  }
  return {
    ok: true,
    data: {
      student: { id: studentId, name: context.studentName, photo_url: null },
      class_name: context.className,
      arm_name: context.armName,
      term_id: termId,
      kind,
      items: skills.data.map((skill) => ({ key: skill.id, label: skill.name, progress_grade_id: ratingBySkill.get(skill.id) ?? null })),
      // The name is the label; value is only the sort rank.
      rating_scale: scale.data.map((level) => ({ id: level.id, value: level.name, label: level.name })),
      // No frontend gate — the API's 403 says no.
      editable: true,
      updated_at: null,
      legacy_rating: legacy,
    },
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Whether rpTraits talks to the deployed backend. */
export function studentTraitsLive(): boolean {
  return !examUsesMock("rpTraits");
}

/** The modal's entry. Live needs the context (School Type + header); without it a live read fails. */
export function getStudentTraitEntry(studentId: string, termId: string, kind: StudentTraitKind, context?: LiveTraitContext): Promise<CrudResult<StudentTraitEntry>> {
  if (studentTraitsLive()) {
    return context ? getLiveEntry(studentId, termId, kind, context) : Promise.resolve({ ok: false, kind: "server" });
  }
  const query = new URLSearchParams({ term_id: termId, kind });
  return examSend("GET", `erp/report-progression/students/${encodeURIComponent(studentId)}/traits?${query}`, undefined, entryFromWire);
}

/**
 * Save the changed ratings (key -> progress_grade_id | null). Live: one PUT
 * per skill, in order, each with its own outcome. Mock: one PUT for all.
 */
export async function saveStudentTraits(studentId: string, termId: string, kind: StudentTraitKind, ratings: Record<string, string | null>): Promise<TraitSaveOutcome> {
  const keys = Object.keys(ratings);
  if (!studentTraitsLive()) {
    const result = await examSend("PUT", `erp/report-progression/students/${encodeURIComponent(studentId)}/traits`, { term_id: termId, kind, ratings }, entryFromWire);
    return result.ok ? { saved: keys, failed: [], entry: result.data } : { saved: [], failed: keys.map((key) => ({ key, result })), entry: null };
  }
  const outcome: TraitSaveOutcome = { saved: [], failed: [], entry: null };
  for (const key of keys) {
    const result = await examSend("PUT", traitsPath(studentId, termId, kind, key), { progress_grade_id: ratings[key] ?? null }, (data) => rec(data));
    if (result.ok) outcome.saved.push(key);
    else outcome.failed.push({ key, result });
  }
  return outcome;
}
