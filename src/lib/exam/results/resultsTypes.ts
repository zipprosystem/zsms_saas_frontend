import type { AssessmentMode } from "@/lib/setup/assessmentConfiguration/assessmentStructure";

/**
 * Exam Stage 2a — COMPUTED results (the read side). Every number here is
 * derived by the backend's computation engine from the entered marks
 * (Stage 1b/1c); the screens only display it. See resultsApi.ts for the
 * contract and resultsEngine.ts for the rules.
 */

/**
 * Per student+subject (and rolled up per student):
 *   rng        — enrolled, nothing entered yet ("result not given")
 *   incomplete — some fields entered, some still blank (blank counts as 0)
 *   ready      — every field in
 *   ne         — EXPLICITLY not enrolled in the subject (a missing enrolment record is never NE)
 */
export const RESULT_STATUSES = ["rng", "incomplete", "ready", "ne"] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];

export const RESULTS_VIEWS = ["all", "grades", "gpa"] as const;
export type ResultsView = (typeof RESULTS_VIEWS)[number];

/** One band of a score grade scale (General classes). Bands are best first; a total belongs to the first band whose `min` it reaches. */
export type ScoreBand = {
  grade: string;
  min: number;
  max: number;
  remark: string;
  grade_weight: number;
  /** null = the school doesn't use GPA for this band (Setup › Grades). */
  gpa: number | null;
  /** The grade counts as a pass (Setup › Grades is_pass). Optional: older seeds don't carry it. */
  is_pass?: boolean;
};

export type ScoreGradeScale = { id: string; name: string; bands: ScoreBand[] };

/** Optional Ranking Rules config (Setup, not built yet). Absent = standard competition ranking. */
export type RankingRules = { method: "competition" | "dense" };

/** A subject column of the class results — what the table's columns are built from. */
export type ResultSubjectColumn = {
  subject_id: string;
  subject_name: string;
  /** Subject units for GPA weighting; null = not set (weighs 1). */
  unit: number | null;
};

/**
 * subject_result — one student × subject × term. General (component_based)
 * classes fill total…subject_position; British (grade_based) classes fill
 * cag / mtg / va. Fields a view doesn't need are omitted from the wire
 * (lean payloads) and read back as null.
 */
export type SubjectResult = {
  subject_id: string;
  status: ResultStatus;
  /** Out of 100 (normalised to the structure's max). */
  total: number | null;
  grade: string | null;
  grade_weight: number | null;
  gpa: number | null;
  remark: string | null;
  /** Rank within the class-arm by subject total (ties share; next rank skips). null when not ranked (RNG / NE). */
  subject_position: number | null;
  /** British: current attainment grade — the term's latest point with an attainment entered. */
  cag: string | null;
  /** British: the student's target grade (reference). */
  mtg: string | null;
  /** British: value added = CAG − MTG in grade steps on the class scale (+ above target, − below, 0 on target). */
  va: number | null;
  /** General: Σ this subject's totals (this + earlier terms with results) ÷ terms actually enrolled. */
  cumulative_average: number | null;
  /** General: the cumulative average's grade. British: the cumulative attainment grade. */
  cumulative_grade: string | null;
  /** The divisor used: terms enrolled (General) / terms with an attainment grade (British). */
  cumulative_terms: number | null;
};

/** student_term_result — one student × term, rolled up from their subject results. */
export type StudentTermResult = {
  status: ResultStatus;
  grand_total: number | null;
  average: number | null;
  /** Rank by average within the arm. null for RNG students and British classes. */
  class_position: number | null;
  overall_grade: string | null;
  /** Σ(subject gpa × units) ÷ Σ units, null units weighing 1. */
  gpa: number | null;
  /** Mean of the subjects' cumulative averages. */
  cumulative_average: number | null;
  /** How many subjects the average divides by (those with a result). */
  subjects_counted: number;
};

export type ClassResultRow = {
  student_id: string;
  student_name: string;
  admission_no: string;
  /** Keyed by subject_id; a subject with no entry here isn't offered to the student. */
  subjects: Record<string, SubjectResult>;
  aggregate: StudentTermResult;
  traits_status: TraitsStatus;
};

/** GET erp/results — the computed class results for one arm and term (one page of students). */
export type ClassResults = {
  assessment_mode: AssessmentMode;
  view: ResultsView;
  academic_year_id: string;
  term_id: string;
  term_name: string;
  class_arm_id: string;
  class_name: string;
  arm_name: string;
  /** The class's grade scale name (score bands for General, attainment scale for British). */
  grade_scale_name: string | null;
  subjects: ResultSubjectColumn[];
  /** Students ranked in this arm (positions are "of" this). */
  ranked_count: number;
  /** Mean of the students' averages (those with one); null for grade-based classes. */
  class_average: number | null;
  viewer: ResultsViewer;
  items: ClassResultRow[];
  total: number;
  page: number;
  limit: number;
  has_more: boolean;
};

/** GET erp/results/:student_id — one student's full computed result for a term. */
export type StudentResult = {
  assessment_mode: AssessmentMode;
  academic_year_id: string;
  term_id: string;
  term_name: string;
  class_arm_id: string;
  class_name: string;
  arm_name: string;
  grade_scale_name: string | null;
  student: { id: string; name: string; admission_no: string };
  subjects: Array<SubjectResult & ResultSubjectColumn>;
  aggregate: StudentTermResult;
  ranked_count: number;
};

// ---------------------------------------------------------------------------
// Results reframe (2026-10-27): arm cards, viewer role, student-wise traits
// ---------------------------------------------------------------------------

/** The caller's role on an arm's results — decides the report view and who enters traits. */
export const RESULTS_VIEWER_ROLES = ["admin", "sectional_head", "class_teacher", "subject_teacher"] as const;
export type ResultsViewerRole = (typeof RESULTS_VIEWER_ROLES)[number];

/**
 * What the caller may see / do on this arm's reports. A subject teacher's
 * report shows only their subjects (`visible_subject_ids`; the rest greyed
 * out); class teacher, sectional head and admin see the full report. Only
 * the class teacher enters the student-wise traits and remarks.
 */
export type ResultsViewer = {
  /** null = not known (live View Results: GET erp/results doesn't say; the scope is derived from its `visible` flags). */
  role: ResultsViewerRole | null;
  report_scope: "full" | "own_subjects";
  /** null = every subject (full report). */
  visible_subject_ids: string[] | null;
  can_enter_traits: boolean;
};

/** none = nothing entered; partial = some ratings / remarks; complete = every rating + both remarks. */
export const TRAITS_STATUSES = ["none", "partial", "complete"] as const;
export type TraitsStatus = (typeof TRAITS_STATUSES)[number];

/** One arm card: GET erp/results/arms. */
export type ArmResultSummary = {
  class_id: string;
  class_name: string;
  class_arm_id: string;
  arm_name: string;
  assessment_mode: AssessmentMode;
  /** null = not known (live View Results builds the cards from entry-options, which carries no counts). */
  student_count: number | null;
  /** Subjects offered in the arm (Broad Sheet cards). null = not known (live). */
  subject_count: number | null;
  /** Mean of the averages of the students who have one; null for grade-based classes or when nobody has a result. */
  class_average: number | null;
  /**
   * Live only: the arm's own CLASS TERM (class_terms.id) for the selected
   * term slot — every class has its own term rows, so the results call
   * needs this, not the slot. Absent on the mock (one term all classes share).
   */
  term_id?: string;
  term_name?: string;
};

export type ResultsArms = {
  academic_year_id: string;
  years: Array<{ id: string; name: string; is_current: boolean }>;
  /** Mock: the year's terms. Live: the term SLOTS (id = term_type First|Second|Third) — each arm carries its class term. */
  terms: Array<{ id: string; name: string }>;
  term_id: string;
  /** Arms in the caller's results scope, classes in school order. */
  items: ArmResultSummary[];
  full_scope: boolean;
};

/** A General Progress Grades level (Setup › Progress Grades). */
/** A General Progress Grade as the traits pop-up lists it; value is alphanumeric (A, 1…), best first. */
export type TraitRatingLevel = { id: string; value: string; label: string; hide_in_report: boolean };
/** progress_grade_id: the rated level, by id; null = not rated. */
export type TraitItem = { key: string; label: string; progress_grade_id: string | null };

/** GET / PUT erp/results/:student_id/traits?term_id= — the class teacher's student-wise entry. */
export type StudentTraits = {
  student_id: string;
  student_name: string;
  term_id: string;
  rating_scale: TraitRatingLevel[];
  psychomotor: TraitItem[];
  affective: TraitItem[];
  class_teacher_remark: string;
  head_teacher_remark: string;
  updated_at: string | null;
  /** Whether the caller may save (class teacher of the arm). */
  editable: boolean;
};

export type SaveStudentTraitsInput = {
  term_id: string;
  /** trait key -> progress_grade_id (null = not rated). */
  ratings: Record<string, string | null>;
  class_teacher_remark: string;
  head_teacher_remark: string;
};
