import { DEV_AUTH_BYPASS } from "@/lib/auth/authBridge";
import { extractErpError } from "@/lib/setup/erpError";
import type { CrudResult } from "@/lib/setup/crudTypes";
import type { AssessmentStructure } from "@/lib/setup/assessmentConfiguration/assessmentStructure";
import { nestedStructureFromWire } from "@/lib/setup/assessmentConfiguration/assessmentStructureWire";
import { realTransport, type HttpMethod, type WireResponse } from "@/lib/setup/assessmentConfiguration/templateCatalog";
import { examMockTransport } from "@/lib/exam/mock/examMockBackend";
import { SUBJECT_RATING_DOMAIN_KEYS } from "@/lib/exam/examTypes";
import type {
  ComponentScores,
  Exam,
  ExamEntryOptions,
  ExamScheduleEntry,
  GradeBasedStructure,
  GradeBookRef,
  GradeMarkRow,
  GradeScale,
  GradeScores,
  MarksSheet,
  RatingScale,
  SaveGradeMarksInput,
  SaveMarksInput,
  SaveStudentMarksInput,
  StudentMarksSheet,
  StudentSubjectMarkInput,
  ReportVariant,
  ScaleLevel,
  SubjectMarkRow,
} from "@/lib/exam/examTypes";

/**
 * Exam — Stage 1b (Manage Exam Result: raw subject-wise marks entry).
 * LIVE / MOCK PER DOMAIN: EXAM_LIVE below holds one flag per exam domain
 * (modelled on the dashboard's DASHBOARD_LIVE). A domain whose flag is
 * false talks to the mock (which answers at the HTTP level, so nothing
 * above the transport changes); true = the real backend. Each client takes
 * its sender from examSender(<its domain>). Under DEV_AUTH_BYPASS every
 * domain is mock, whatever the flags say (the bypass token must never
 * reach a real endpoint).
 *
 * PROPOSED REST contract — aligned to Exam-Backend-Spec §2.4 + §4 (as
 * relayed by Matthew, 2026-10-23); names not in the spec are marked (new):
 *
 *   subject_mark (raw entry, one per exam × student × subject):
 *     exam_id, student_id, subject_id, class_arm_id, academic_year_id,
 *     component_scores jsonb  { <component id | subfield id>: number|null }
 *                             keys = the Stage 1a structure's leaves for
 *                             the exam's kind (CA vs Exam components)
 *     present bool|null       attendance for this exam
 *     entered_by_staff_id, mark_completed bool, subject_remark
 *     (British adds current_attainment — Stage 1b grade_based, not here.)
 *
 *   GET /api/v1/erp/exams/:id/marks?subject_id=&class_arm_id=
 *     -> { exam, subject_id, class_arm_id,
 *          assessment_structure_id (new: the structure in force for that
 *            class/subject, resolved server-side; null = none),
 *          entry_open (new: false once the cutoff has passed),
 *          items: [{ student_id, student_name, admission_no, seat_no,
 *                    component_scores, present, mark_completed,
 *                    subject_remark, entered_by_staff_id, updated_at }] }
 *     items = the subject's enrolled students for that arm (electives:
 *     only students taking it), each with their current mark (or empty).
 *     403 OUT_OF_SCOPE outside the caller's effective_scope.
 *
 *   PUT /api/v1/erp/exams/:id/marks   (batch — save the grid)
 *     body { subject_id, class_arm_id,
 *            rows: [{ student_id, component_scores, present,
 *                     mark_completed, subject_remark }] }
 *     Upserts the given rows; returns the same shape as GET.
 *     422 VALIDATION_ERROR  score > field max / < 0, unknown field key,
 *                           student not enrolled, remark > 500 chars
 *                           (message led by the path, e.g.
 *                           "rows.3.component_scores.<id>: …")
 *     403 ENTRY_CLOSED      past the exam's cutoff
 *     403 OUT_OF_SCOPE      outside effective_scope
 *     409 NO_ASSESSMENT_STRUCTURE  nothing in force for the class
 *
 *   EXAM LIST (Academics › Exam › List): see examListApi.ts (its own
 *   domain, LIVE). The draft/active rule still holds here: only ACTIVE
 *   exams are scoreable; marks / grade-book on a draft exam -> 409
 *   EXAM_NOT_SCOREABLE; on another class's exam -> 409 EXAM_CLASS_MISMATCH.
 *   GET /api/v1/erp/exams/entry-options?academic_year_id=
 *     -> { academic_year_id, years, terms, classes[{id,name,arms[]}],
 *          subjects[{class_arm_id, subject_id, subject_name}], full_scope }
 *     The class-arm/subject pairs the CALLER may enter marks for
 *     (effective_scope: admin = all; teacher = their assignments).
 *
 * GRADE-BASED (Stage 1c, British — Academic Report). Same two endpoints;
 * the class's resolved structure decides the shape (assessment_mode):
 *
 *   GET  .../marks  -> { assessment_mode: "grade_based", exam, subject_id,
 *          class_arm_id, assessment_structure_id, entry_open,
 *          auto_fill_attainment,   (addition) the class's "auto-fill
 *            attainment from Grade Book" setting (examSettingsApi.ts)
 *          structure: { id, name,
 *            attainment: { id, name, grade_scale_id },
 *            rating_domains: [{ id, key, name, rating_scale_id }] } | null,
 *          grade_scales: [{ id, name, grades: [{ code, label, weight }] }],  weight = the grade's numeric value (see examSettingsApi)
 *          rating_scales: [{ id, name, levels: [{ code, label, value }] }],
 *            the rating domains' scale = the BRITISH Progress Grades (Setup ›
 *            Progress Grades): code = progress_grade_id, label = its name,
 *            value = its value. A rating domain's component_score is that
 *            progress_grade_id (same as the traits entry); 422 for an id
 *            that isn't a British level.
 *          items: [{ …same row fields…, component_scores: { <leaf id>: code|null },
 *                    mtg,             read-only: the single target grade
 *                    grade_book: { total, grade } | null,
 *                      (changed) THIS point's Grade Book — total /100 from
 *                      the Grade Book entry page and its grade on the
 *                      class's attainment scale (null grade = no score
 *                      range matches). null = not entered, or the point's
 *                      show_grade_book is off. Replaces the old seeded
 *                      grade_book grade reference.
 *                    attainment_auto }] }  (addition) true = the
 *                      attainment in component_scores was auto-filled from
 *                      the Grade Book (auto-fill ON, nothing entered) —
 *                      not a saved entry. Sending null for it keeps it
 *                      auto-filled; sending a code overrides it.
 *     component_scores carry the attainment grade + one rating per domain;
 *     subject_remark is the subject comment — a FULL report point only:
 *     on a "progress" point it is hidden entirely (GET answers "", PUT
 *     ignores it and stores ""). Score sheets answer with
 *     assessment_mode: "component_based" and the shape above.
 *   PUT  .../marks  same body as the score sheet, component_scores values
 *     are codes: 422 when a key isn't a leaf of the resolved structure or a
 *     code isn't on that leaf's scale.
 *   entry-options: each class carries assessment_mode (proposed), so each
 *     screen lists only its own classes.
 *   Rating domains on this subject-wise grid are Engagement + Learning
 *     Behaviour only; student-wise domains (Boarding Commitment, Form Tutor,
 *     House) are Report Progression (Stage 3) — the reader drops any others.
 *   Present / mark_completed: stored as sent. The screens auto-tick them
 *     (Present once CAG is in; completed once the variant's required fields
 *     are in: progress = CAG + Engagement + Learning Behaviour, full = those
 *     + Comment) — UI behaviour, no server derivation.
 *
 * STUDENT-WISE (Report Progression Stage 2 — View Details). The same
 * subject_mark rows, pivoted to ONE student (all their subjects); reads and
 * writes go to the same rows as the subject-wise sheets above, so the two
 * views stay in sync both ways. PROPOSED:
 *
 *   GET /api/v1/erp/exams/:id/marks/students/:student_id
 *     -> the subject-wise GET's shape with student_id in place of
 *        subject_id, and items = one row per subject: { subject_id,
 *        subject_name, …the same row fields (student_* repeat the
 *        student) }. Score sheets as component_based; British as
 *        grade_based with the structure / scales inline. Rows = the
 *        subjects the student takes that term (electives: only if taken;
 *        NE never listed), cut to the caller's student-wise scope:
 *          admin / sectional head / the arm's class teacher (form tutor)
 *            -> every subject;
 *          subject teacher -> only the subjects they teach THIS student
 *            (subject-set aware, as Report Progression).
 *        Every listed row is editable (scope = what you may enter).
 *        403 OUT_OF_SCOPE when the caller may see none of them.
 *   PUT /api/v1/erp/exams/:id/marks/students/:student_id
 *     body { class_arm_id, rows: [{ subject_id, component_scores, present,
 *            mark_completed, subject_remark }] }
 *     Same per-row validation and errors as the subject-wise PUT (message
 *     led by "rows.<i>…"); a subject outside the caller's student-wise
 *     scope -> 403 OUT_OF_SCOPE. All-or-nothing. Returns the GET shape.
 *     FLAGGED: the form tutor may enter EVERY subject here (brief), wider
 *     than the subject-wise screens (their own assignments only).
 *
 * Reconcile with Muntajir (Matthew, 2026-10-23): attainment + ratings in
 * component_scores, comment as subject_remark, MTG + Grade Book as
 * per-student references on the marks GET.
 *
 * Stage 1b/1c are raw entry only: no totals, grades, VA, averages or
 * positions are stored (Stage 2). Totals on screen are live display sums.
 */
export const EXAM_LIVE = {
  /** Academics › Exam › List: class cards, the create / edit wizard, complete, delete (examListApi.ts). */
  examList: true,
  /**
   * Manage Exam Result (General score entry): its entry filters, active-exam
   * list and the marks GET / PUT. Live contract: see "LIVE MARKS" below.
   */
  marks: true,
  /**
   * Academic Report (British grade entry) — split from `marks` (Matthew,
   * 2026-12-03): its grid needs the class's grading-scale bands and the
   * structure's rating-scale points, which aren't wired to the live scales yet.
   */
  academicReport: false,
  gradeBook: false,
  /*
   * Report Progression — split per screen (2026-12-08) so each flips on its
   * own; every one has its own sender, query-key namespace and acting-as
   * domain (reportProgression/*Api.ts). Live contract: backend 9b2f4ea.
   */
  /**
   * Landing (per-arm cards + progression %) and the arm view's rows — READ
   * only (live 2026-12-08). Contract: reportProgressionApi.ts "LIVE".
   */
  rpProgress: true,
  /**
   * View Details: the student-wise entry — marks pivot, term-remark comments,
   * attendance (live 2026-12-08, GENERAL only; British waits for
   * academicReport). Contract: examApi "LIVE STUDENT-WISE" +
   * reportProgression/liveStudentEntryApi.ts.
   */
  rpStudentEntry: true,
  /**
   * Psychomotor / Affective ratings on the live View Details (live
   * 2026-12-09, GENERAL Exam point only). Composed client-side from the
   * skill masters + General Progress Grades + GET erp/traits; one PUT per
   * skill. Contract: reportProgression/studentTraitsApi.ts "LIVE". British
   * comment grades (domain form_tutor / house) are NOT wired.
   */
  rpTraits: true,
  /**
   * Publish / Unpublish / Stamp, report-card generation and View PDF (live
   * 2026-12-09). Per report card (POST erp/report-cards/:id/…), generate
   * per student first when a row has no card, publish-all for the arm;
   * View PDF = the rendered file's signed URL (GET erp/files/:id/download-url).
   * Contract: reportProgression/reportProgressionApi.ts "LIVE PUBLISH".
   */
  rpPublish: true,
  /**
   * The inline View Report viewer opened from Report Progression (live
   * 2026-12-11, GENERAL only): the read-only GET erp/report-cards/preview,
   * mapped onto the template payload. Never POST generate (it re-renders the
   * PDF and clears published_at). Contract: reportProgression/liveReportPreviewApi.ts.
   */
  rpViewer: true,
  /** HELD — no delivery route; do not wire. Send Result to Parent stays on the mock. */
  rpSend: false,
  /** Setup › Grades, Progress Grades, trait masters. */
  grades: false,
  /**
   * View Results only: the arm cards and the class result list (resultsApi
   * getResultArms / getClassResults), on GET erp/results. Split from
   * `results` (2026-12-07) because View Report, the class PDF and the traits
   * panel have no matching backend route yet — they stay on `results`.
   */
  viewResults: true,
  /** View Report / report cards, the class PDF, the View Results traits panel. */
  results: false,
  broadsheet: false,
  examSettings: false,
} as const;

export type ExamDomain = keyof typeof EXAM_LIVE;

/** Whether this domain talks to the mock — its screens show the dev-only "acting as" picker only then. */
export function examUsesMock(domain: ExamDomain): boolean {
  return DEV_AUTH_BYPASS || !EXAM_LIVE[domain];
}

function transportFor(domain: ExamDomain) {
  return examUsesMock(domain) ? examMockTransport : realTransport;
}

export const examQueryKeys = {
  all: ["exam"] as const,
  entryOptions: (yearId: string | null) => ["exam", "entryOptions", yearId ?? "current"] as const,
  exams: (yearId: string, termId: string, classId: string) => ["exam", "exams", yearId, termId, classId] as const,
  /** Exam List: the academic years (session filter / wizard). */
  listYears: () => ["exam", "exams", "listYears"] as const,
  /** Exam List: one year's classes, terms and exams. */
  listYear: (yearId: string) => ["exam", "exams", "listYear", yearId] as const,
  formOptions: (classId: string, termId: string) => ["exam", "exams", "formOptions", classId, termId] as const,
  marks: (examId: string, subjectId: string, armId: string) => ["exam", "marks", examId, subjectId, armId] as const,
};

// ---------------------------------------------------------------------------
// Transport + error mapping
// ---------------------------------------------------------------------------

function toResult<T>(status: number, body: unknown): CrudResult<T> {
  const { code, message } = extractErpError(body);
  const text = message ?? undefined;
  if (status === 403 || code === "FORBIDDEN" || code === "OUT_OF_SCOPE" || code === "ENTRY_CLOSED") {
    return { ok: false, kind: "forbidden", message: text };
  }
  if (status === 404 || status === 409) return { ok: false, kind: "conflict", message: text, code: code ?? undefined };
  // 422 stays a "server" result carrying its status (never retried) and the backend's message for the banner.
  return { ok: false, kind: "server", message: text, status };
}

export type ExamSend = <T>(method: HttpMethod, path: string, payload: unknown, onSuccess: (body: unknown) => T | null) => Promise<CrudResult<T>>;

/** The sender for one exam domain — mock or real per EXAM_LIVE (every exam client takes one). */
export function examSender(domain: ExamDomain): ExamSend {
  return (method, path, payload, onSuccess) => send(domain, method, path, payload, onSuccess);
}

async function send<T>(domain: ExamDomain, method: HttpMethod, path: string, payload: unknown, onSuccess: (body: unknown) => T | null): Promise<CrudResult<T>> {
  let response: WireResponse;
  try {
    response = await transportFor(domain)(method, path, payload);
  } catch {
    return { ok: false, kind: "network" };
  }
  if (response.status < 200 || response.status >= 300) return toResult<T>(response.status, response.body);
  const data = onSuccess((response.body as { data?: unknown } | null)?.data);
  return data === null ? { ok: false, kind: "server" } : { ok: true, data };
}

// ---------------------------------------------------------------------------
// Tolerant wire readers
// ---------------------------------------------------------------------------

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function s(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function scheduleEntryFromWire(value: unknown): ExamScheduleEntry {
  const r = rec(value);
  return { subject_id: s(r.subject_id), date: optText(r.date), start_time: optText(r.start_time), end_time: optText(r.end_time) };
}

export function examFromWire(value: unknown): Exam {
  const r = rec(value);
  return {
    id: s(r.id),
    name: s(r.name),
    assessment_mode: r.assessment_mode === "grade_based" ? "grade_based" : "component_based",
    kind: r.kind === "exam" ? "exam" : r.kind === "ca" ? "ca" : null,
    category: r.category === "ca" ? "ca" : "exam",
    report_variant: r.report_variant === "progress" || r.report_variant === "full" ? (r.report_variant as ReportVariant) : null,
    academic_year_id: s(r.academic_year_id),
    term_id: s(r.term_id),
    class_id: s(r.class_id),
    component_ids: Array.isArray(r.component_ids) ? r.component_ids.filter((id): id is string => typeof id === "string") : null,
    result_title: optText(r.result_title),
    start_date: optText(r.start_date),
    end_date: optText(r.end_date),
    duration_minutes: typeof r.duration_minutes === "number" && Number.isFinite(r.duration_minutes) ? r.duration_minutes : null,
    report_date: optText(r.report_date),
    entry_closes_on: optText(r.entry_closes_on),
    status: r.status === "draft" ? "draft" : "active",
    schedule: arr(r.schedule).map(scheduleEntryFromWire),
    is_auto: r.is_auto === true,
    // Default shown; only an explicit false hides the point's Grade Book.
    show_grade_book: r.show_grade_book !== false,
    show_va: r.show_va !== false,
  };
}

function scoresFromWire(value: unknown): ComponentScores {
  const scores: ComponentScores = {};
  for (const [key, score] of Object.entries(rec(value))) {
    scores[key] = typeof score === "number" && Number.isFinite(score) ? score : null;
  }
  return scores;
}

function markRowFromWire(value: unknown): SubjectMarkRow {
  const r = rec(value);
  return {
    student_id: s(r.student_id),
    student_name: s(r.student_name),
    admission_no: s(r.admission_no),
    seat_no: s(r.seat_no),
    component_scores: scoresFromWire(r.component_scores),
    present: typeof r.present === "boolean" ? r.present : null,
    mark_completed: r.mark_completed === true,
    subject_remark: s(r.subject_remark),
    entered_by_staff_id: typeof r.entered_by_staff_id === "string" ? r.entered_by_staff_id : null,
    updated_at: typeof r.updated_at === "string" ? r.updated_at : null,
  };
}

function levelsFromWire(value: unknown): ScaleLevel[] {
  return arr(value)
    .map((item) => {
      const x = rec(item);
      const level: ScaleLevel = { code: typeof x.code === "string" ? x.code : String(x.code ?? ""), label: s(x.label) };
      if (typeof x.weight === "number" && Number.isFinite(x.weight)) level.weight = x.weight;
      // A rating level's value is alphanumeric text (A, 1…); a number is read as its digits.
      if (typeof x.value === "string" && x.value.trim()) level.value = x.value.trim();
      else if (typeof x.value === "number" && Number.isFinite(x.value)) level.value = String(x.value);
      return level;
    })
    .filter((level) => level.code);
}

function gradeScoresFromWire(value: unknown): GradeScores {
  const scores: GradeScores = {};
  for (const [key, code] of Object.entries(rec(value))) {
    scores[key] = typeof code === "string" && code ? code : typeof code === "number" ? String(code) : null;
  }
  return scores;
}

function gradeStructureFromWire(value: unknown): GradeBasedStructure | null {
  const r = rec(value);
  const attainment = rec(r.attainment);
  if (!s(r.id) || !s(attainment.id)) return null;
  return {
    id: s(r.id),
    name: s(r.name),
    attainment: { id: s(attainment.id), name: s(attainment.name), grade_scale_id: s(attainment.grade_scale_id) },
    rating_domains: arr(r.rating_domains)
      .map((item) => {
        const x = rec(item);
        return { id: s(x.id), key: s(x.key), name: s(x.name), rating_scale_id: s(x.rating_scale_id) };
      })
      // Subject-wise domains only — anything student-wise belongs to Report Progression.
      .filter((domain) => domain.id && (SUBJECT_RATING_DOMAIN_KEYS as readonly string[]).includes(domain.key)),
  };
}

function gradeBookRefFromWire(value: unknown): GradeBookRef | null {
  const r = rec(value);
  if (typeof r.total !== "number" || !Number.isFinite(r.total)) return null;
  return { total: r.total, grade: typeof r.grade === "string" && r.grade ? r.grade : null };
}

function gradeRowFromWire(value: unknown): GradeMarkRow {
  const r = rec(value);
  const code = (field: unknown) => (typeof field === "string" && field ? field : null);
  return {
    ...markRowFromWire(value),
    component_scores: gradeScoresFromWire(r.component_scores),
    mtg: code(r.mtg),
    grade_book: gradeBookRefFromWire(r.grade_book),
    attainment_auto: r.attainment_auto === true,
  };
}

function sheetFromWire(value: unknown): MarksSheet | null {
  const r = rec(value);
  if (!r.exam) return null;
  const common = {
    exam: examFromWire(r.exam),
    subject_id: s(r.subject_id),
    class_arm_id: s(r.class_arm_id),
    assessment_structure_id: typeof r.assessment_structure_id === "string" && r.assessment_structure_id ? r.assessment_structure_id : null,
    entry_open: r.entry_open !== false,
  };
  if (r.assessment_mode === "grade_based") {
    return {
      ...common,
      assessment_mode: "grade_based",
      auto_fill_attainment: r.auto_fill_attainment === true,
      structure: gradeStructureFromWire(r.structure),
      grade_scales: arr(r.grade_scales).map((item): GradeScale => ({ id: s(rec(item).id), name: s(rec(item).name), grades: levelsFromWire(rec(item).grades) })),
      rating_scales: arr(r.rating_scales).map((item): RatingScale => ({ id: s(rec(item).id), name: s(rec(item).name), levels: levelsFromWire(rec(item).levels) })),
      items: arr(r.items).map(gradeRowFromWire),
    };
  }
  // Absent mode = the Stage 1b score sheet (backwards compatible).
  return {
    assessment_mode: "component_based",
    exam: examFromWire(r.exam),
    subject_id: s(r.subject_id),
    class_arm_id: s(r.class_arm_id),
    assessment_structure_id: typeof r.assessment_structure_id === "string" && r.assessment_structure_id ? r.assessment_structure_id : null,
    entry_open: r.entry_open !== false,
    items: arr(r.items).map(markRowFromWire),
  };
}

/** Shared with examListApi.ts (the mock Exam List reads its years / terms from the same endpoint). */
export function entryOptionsFromWire(value: unknown): ExamEntryOptions | null {
  const r = rec(value);
  if (!Array.isArray(r.years)) return null;
  const idName = (item: unknown) => {
    const x = rec(item);
    return { id: s(x.id), name: s(x.name) };
  };
  return {
    academic_year_id: s(r.academic_year_id),
    years: arr(r.years).map((item) => ({ ...idName(item), is_current: rec(item).is_current === true })),
    terms: arr(r.terms).map(idName),
    classes: arr(r.classes).map((item) => {
      const mode = rec(item).assessment_mode;
      return {
        ...idName(item),
        arms: arr(rec(item).arms).map(idName),
        assessment_mode: mode === "component_based" || mode === "grade_based" ? mode : null,
      };
    }),
    subjects: arr(r.subjects).map((item) => {
      const x = rec(item);
      return { class_arm_id: s(x.class_arm_id), subject_id: s(x.subject_id), subject_name: s(x.subject_name) };
    }),
    full_scope: r.full_scope === true,
  };
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

/**
 * The entry screens' filter options (year / class / arm / term / subject),
 * for the calling screen's domain — a live screen gets real ids, a mock
 * screen keeps the mock's (Grade Book and Academic Report share this).
 */
export function getEntryOptions(yearId: string | null, domain: ExamDomain): Promise<CrudResult<ExamEntryOptions>> {
  if (!examUsesMock(domain)) return liveEntryOptions(domain, yearId);
  const query = yearId ? `?academic_year_id=${encodeURIComponent(yearId)}` : "";
  return send(domain, "GET", `erp/exams/entry-options${query}`, undefined, entryOptionsFromWire);
}

/** The class's ACTIVE exams for a term — what the entry screens may score. */
export function listExams(yearId: string, termId: string, classId: string, domain: ExamDomain): Promise<CrudResult<Exam[]>> {
  if (!examUsesMock(domain)) return liveActiveExams(domain, yearId, termId, classId);
  const query = new URLSearchParams({ academic_year_id: yearId, term_id: termId, class_id: classId, status: "active" });
  return send(domain, "GET", `erp/exams?${query}`, undefined, (data) => arr(rec(data).items).map(examFromWire));
}

function marksPath(examId: string, subjectId: string, armId: string): string {
  return `erp/exams/${encodeURIComponent(examId)}/marks?${new URLSearchParams({ subject_id: subjectId, class_arm_id: armId })}`;
}

export function getMarks(domain: ExamDomain, exam: Exam, subjectId: string, armId: string): Promise<CrudResult<MarksSheet>> {
  if (!examUsesMock(domain)) return send(domain, "GET", marksPath(exam.id, subjectId, armId), undefined, liveSheetReader(exam, subjectId, armId));
  const query = new URLSearchParams({ subject_id: subjectId, class_arm_id: armId });
  return send(domain, "GET", `erp/exams/${encodeURIComponent(exam.id)}/marks?${query}`, undefined, sheetFromWire);
}

export function saveMarks(domain: ExamDomain, exam: Exam, input: SaveMarksInput | SaveGradeMarksInput): Promise<CrudResult<MarksSheet>> {
  if (!examUsesMock(domain)) {
    // Live: subject + arm ride the query string; the body is the bare row array.
    const rows = input.rows.map((row) => ({
      student_id: row.student_id,
      present: row.present,
      component_scores: row.component_scores,
      subject_remark: row.subject_remark.trim() ? row.subject_remark : null,
      mark_completed: row.mark_completed,
    }));
    return send(domain, "PUT", marksPath(exam.id, input.subject_id, input.class_arm_id), rows, liveSheetReader(exam, input.subject_id, input.class_arm_id));
  }
  return send(domain, "PUT", `erp/exams/${encodeURIComponent(exam.id)}/marks`, input, sheetFromWire);
}

// ---------------------------------------------------------------------------
// LIVE MARKS — deployed backend (src/modules/exams, read via gh at 7e1ec0a,
// 2026-12-03). Envelope { success, data }; lists { items, total, page,
// limit ≤ 200, has_more }.
//   GET erp/exams/entry-options   (no query; the caller's scope)
//     -> { scope: all|assigned, academic_years[{ id, name, is_current }],
//          terms[{ id (class term), academic_year_id, name, sequence, … }],
//          classes[{ id, name, school_type_id, assessment_mode, arms[] }],
//          subjects[{ id, name, class_id }], exams[active only] }
//     Terms carry no class_id and classes no year, so the year's class
//     terms come from GET erp/exams/class-cards?academic_year_id= (FLAGGED
//     for Muntajir: entry-options selects terms.class_id but doesn't return it).
//   GET erp/exams?academic_year_id=&term_id=&class_id=   (exam rows — see
//     examListApi.ts; `status` there is the marks state open|locked|
//     published, NOT draft/active, so it's never sent as a filter here)
//   GET erp/exams/:id/marks?subject_id=&class_arm_id=   (both required)
//     -> { entry_open, assessment_mode, assessment_structure (the exam's
//          frozen snapshot: nested_components[{ id, name, category,
//          max_score, weight, display_order, breakdown, subfields[] }]),
//          students[{ student_id, name, seat_no, class_arm_id, present,
//          component_scores, subject_remark, mark_completed, mtg,
//          grade_book }] }   (no exam object, no admission_no)
//   PUT erp/exams/:id/marks?subject_id=&class_arm_id=
//     body [{ student_id, present, component_scores, subject_remark|null,
//            mark_completed }]  (1–500 rows) -> the GET shape.
//     Leaf keys: subfield id, else component id (the exam's component only).
//     The backend auto-ticks present / mark_completed too.
//   Errors (message shown as sent): 422 exam_not_active (draft), 403
//     FORBIDDEN "Marks can be entered only while the exam is open" /
//     "Mark entry is closed after the cutoff", 403 FORBIDDEN out of scope,
//     422 VALIDATION_ERROR "row 3 (<id>): …", 404 SUBJECT_NOT_FOUND.
//   Entry window: an exam is created `open`; with no cutoff row it stays
//     open (Cutoff Management isn't wired — nothing closes it).
// ---------------------------------------------------------------------------

/** A live exam row, read into the app's Exam (the shape examFromWire reads). */
export function liveExamFromWire(value: unknown): Exam {
  const r = rec(value);
  const mode = r.assessment_mode === "grade_based" ? "grade_based" : "component_based";
  const kind = r.kind === "ca" ? "ca" : "exam";
  return examFromWire({
    ...r,
    assessment_mode: mode,
    category: kind,
    // The app's kind is the component category — null on a British point.
    kind: mode === "grade_based" ? null : kind,
    // lifecycle_status is draft / active; the backend's `status` is the marks-entry state.
    status: r.lifecycle_status === "draft" ? "draft" : "active",
    component_ids: typeof r.assessment_component_id === "string" && r.assessment_component_id ? [r.assessment_component_id] : null,
    schedule: arr(r.timetable),
    is_auto: r.is_auto_created === true,
    entry_closes_on: null,
  });
}

const LIVE_PAGE_LIMIT = 200;
/** Safety stop for the page walks. */
const LIVE_MAX_PAGES = 50;

/** GET every page of a live paged list (limit LIVE_PAGE_LIMIT, stops at has_more false). */
export async function walkLive<T>(domain: ExamDomain, path: string, read: (item: unknown) => T): Promise<CrudResult<T[]>> {
  const items: T[] = [];
  for (let page = 1; page <= LIVE_MAX_PAGES; page += 1) {
    const joiner = path.includes("?") ? "&" : "?";
    const result = await send(domain, "GET", `${path}${joiner}page=${page}&limit=${LIVE_PAGE_LIMIT}`, undefined, (data) => {
      const r = rec(data);
      return { items: arr(r.items).map(read), has_more: r.has_more === true };
    });
    if (!result.ok) return result;
    items.push(...result.data.items);
    if (!result.data.has_more || result.data.items.length === 0) break;
  }
  return { ok: true, data: items };
}

const TERM_ORDER: Record<string, number> = { First: 1, Second: 2, Third: 3 };

async function liveEntryOptions(domain: ExamDomain, yearId: string | null): Promise<CrudResult<ExamEntryOptions>> {
  const options = await send(domain, "GET", "erp/exams/entry-options", undefined, (data) => rec(data));
  if (!options.ok) return options;
  const r = options.data;
  const years = arr(r.academic_years).map((item) => {
    const x = rec(item);
    return { id: s(x.id), name: s(x.name), is_current: x.is_current === true };
  });
  const academicYearId = yearId && years.some((year) => year.id === yearId) ? yearId : (years.find((year) => year.is_current)?.id ?? years[0]?.id ?? "");
  const fullScope = r.scope === "all";
  if (!academicYearId) return { ok: true, data: { academic_year_id: "", years, terms: [], classes: [], subjects: [], full_scope: fullScope } };

  // The year's class terms (one card per class term) — they also say which classes belong to the year.
  const cards = await walkLive(domain, `erp/exams/class-cards?academic_year_id=${encodeURIComponent(academicYearId)}`, (item) => {
    const x = rec(item);
    return { class_id: s(x.class_id), term_id: s(x.term_id), term_name: s(x.term_name), term_type: s(x.term_type) };
  });
  if (!cards.ok) return cards;
  const yearClassIds = new Set(cards.data.map((card) => card.class_id));

  const classes = arr(r.classes)
    .map((item) => {
      const x = rec(item);
      const mode = x.assessment_mode;
      return {
        id: s(x.id),
        name: s(x.name),
        arms: arr(x.arms).map((arm) => ({ id: s(rec(arm).id), name: s(rec(arm).name) })),
        assessment_mode: mode === "component_based" || mode === "grade_based" ? mode : null,
        school_type_id: optText(x.school_type_id),
      } satisfies ExamEntryOptions["classes"][number];
    })
    .filter((cls) => cls.id && yearClassIds.has(cls.id));
  const inScope = new Set(classes.map((cls) => cls.id));
  const terms = cards.data
    .filter((card) => card.term_id && inScope.has(card.class_id))
    .sort((a, b) => (TERM_ORDER[a.term_type] ?? 9) - (TERM_ORDER[b.term_type] ?? 9))
    .map((card) => ({ id: card.term_id, name: card.term_name, class_id: card.class_id, term_type: card.term_type }));
  const classSubjects = arr(r.subjects).map((item) => {
    const x = rec(item);
    return { id: s(x.id), name: s(x.name), class_id: s(x.class_id) };
  });
  // Subjects are per class on the backend: every arm of the class offers them.
  const subjects = classes.flatMap((cls) =>
    cls.arms.flatMap((arm) =>
      classSubjects.filter((subject) => subject.class_id === cls.id).map((subject) => ({ class_arm_id: arm.id, subject_id: subject.id, subject_name: subject.name })),
    ),
  );
  return { ok: true, data: { academic_year_id: academicYearId, years, terms, classes, subjects, full_scope: fullScope } };
}

async function liveActiveExams(domain: ExamDomain, yearId: string, termId: string, classId: string): Promise<CrudResult<Exam[]>> {
  const query = new URLSearchParams({ academic_year_id: yearId, term_id: termId, class_id: classId });
  const result = await walkLive(domain, `erp/exams?${query}`, liveExamFromWire);
  if (!result.ok) return result;
  // Active only (a draft has no entry); CA before Exam.
  return { ok: true, data: result.data.filter((exam) => exam.status === "active").sort((a, b) => Number(a.category === "exam") - Number(b.category === "exam")) };
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/**
 * The exam's frozen structure snapshot, as the app's AssessmentStructure
 * (General only). Reads `nested_components` via the shared reader
 * (assessmentStructureWire.ts) that the Assessment Types screen also uses;
 * a snapshot is never a Grade Book here.
 */
function structureFromSnapshot(value: unknown): AssessmentStructure | null {
  const r = rec(value);
  if (r.mode !== "component_based" || !s(r.id)) return null;
  return { ...nestedStructureFromWire(r), mode: "component_based", is_grade_book: false };
}

function liveMarkRowFromWire(value: unknown): SubjectMarkRow {
  const r = rec(value);
  const scores: ComponentScores = {};
  for (const [key, score] of Object.entries(rec(r.component_scores))) scores[key] = num(score);
  return {
    student_id: s(r.student_id),
    student_name: s(r.name),
    admission_no: "",
    seat_no: s(r.seat_no),
    component_scores: scores,
    present: typeof r.present === "boolean" ? r.present : null,
    mark_completed: r.mark_completed === true,
    subject_remark: s(r.subject_remark),
    entered_by_staff_id: null,
    updated_at: null,
  };
}

/** The live marks GET / PUT answer, read into the sheet (the exam comes from the caller — the response has none). */
function liveSheetReader(exam: Exam, subjectId: string, armId: string): (data: unknown) => MarksSheet | null {
  return (data) => {
    const r = rec(data);
    if (!Array.isArray(r.students)) return null;
    const snapshot = rec(r.assessment_structure);
    const common = { exam, subject_id: subjectId, class_arm_id: armId, assessment_structure_id: optText(snapshot.id), entry_open: r.entry_open === true };
    if (r.assessment_mode === "grade_based") {
      // A British exam: the General screen only points to Academic Report (still mock) — no grid is built.
      return { ...common, assessment_mode: "grade_based", auto_fill_attainment: false, structure: null, grade_scales: [], rating_scales: [], items: [] };
    }
    return { ...common, assessment_mode: "component_based", structure: structureFromSnapshot(snapshot), items: arr(r.students).map(liveMarkRowFromWire) };
  };
}

// ---------------------------------------------------------------------------
// Student-wise sheet (Report Progression › View Details)
// ---------------------------------------------------------------------------

function subjectKeyed(value: unknown): { subject_id: string; subject_name: string } {
  const r = rec(value);
  return { subject_id: s(r.subject_id), subject_name: s(r.subject_name) };
}

function studentSheetFromWire(value: unknown): StudentMarksSheet | null {
  const r = rec(value);
  // Same readers as the subject-wise sheet; the pivot swaps subject_id for student_id and keys each row by its subject.
  const base = r.exam ? sheetFromWire(r) : null;
  if (!base) return null;
  const wireItems = arr(r.items);
  const keyed = <T,>(rows: T[]) => rows.map((row, i) => ({ ...row, ...subjectKeyed(wireItems[i]) }));
  const student_id = s(r.student_id);
  if (base.assessment_mode === "grade_based") {
    const { exam, class_arm_id, assessment_structure_id, entry_open, auto_fill_attainment, structure, grade_scales, rating_scales } = base;
    return { assessment_mode: "grade_based", exam, student_id, class_arm_id, assessment_structure_id, entry_open, auto_fill_attainment, structure, grade_scales, rating_scales, items: keyed(base.items) };
  }
  const { exam, class_arm_id, assessment_structure_id, entry_open } = base;
  return { assessment_mode: "component_based", exam, student_id, class_arm_id, assessment_structure_id, entry_open, items: keyed(base.items) };
}

export const studentMarksQueryKey = (examId: string, studentId: string) => ["exam", "marks", "student", examId, studentId] as const;

export function getStudentMarks(examId: string, studentId: string): Promise<CrudResult<StudentMarksSheet>> {
  return send("rpStudentEntry", "GET", `erp/exams/${encodeURIComponent(examId)}/marks/students/${encodeURIComponent(studentId)}`, undefined, studentSheetFromWire);
}

export function saveStudentMarks(examId: string, studentId: string, input: SaveStudentMarksInput): Promise<CrudResult<StudentMarksSheet>> {
  return send("rpStudentEntry", "PUT", `erp/exams/${encodeURIComponent(examId)}/marks/students/${encodeURIComponent(studentId)}`, input, studentSheetFromWire);
}

// ---------------------------------------------------------------------------
// LIVE STUDENT-WISE (Report Progression › View Details, EXAM_LIVE.rpStudentEntry;
// backend src/modules/exams, read via gh at main 5e5bd0a, 2026-12-08).
//   GET erp/exams/student-marks?class_id=&student_id=&term_id=&exam_id=
//     (aliases class / student / term / point; class = a CLASS id, term =
//     the class term, exam_id = the point's exam)
//     -> { exam_id, student_id, name, seat_no, class_id, term_id,
//          class_arm_id, entry_open, assessment_mode, assessment_structure
//          (the exam's frozen snapshot), subjects[{ subject_id, name,
//          subject_group, present, component_scores, subject_remark,
//          mark_completed, mtg, grade_book }] }
//     Rows = the subjects the caller may see for this student (admin: all;
//     403 when a non-admin sees none). Same subject_marks rows as the
//     subject-wise sheet.
//   Write: there is NO student-wise PUT. Each changed subject is the
//     subject-wise PUT erp/exams/:id/marks?subject_id=&class_arm_id= with a
//     one-row body (an upsert — other students' rows are untouched), so a
//     save is N independent requests and can partly fail.
// ---------------------------------------------------------------------------

export type LiveStudentMarks = { sheet: StudentMarksSheet; name: string; seat_no: string };

/** The live student-marks GET, read into the student-wise sheet (the exam comes from the caller — the response has only its id). */
function liveStudentSheetReader(exam: Exam): (data: unknown) => LiveStudentMarks | null {
  return (data) => {
    const r = rec(data);
    if (!Array.isArray(r.subjects)) return null;
    const studentId = s(r.student_id);
    const name = s(r.name);
    const snapshot = rec(r.assessment_structure);
    const common = { exam, student_id: studentId, class_arm_id: s(r.class_arm_id), assessment_structure_id: optText(snapshot.id), entry_open: r.entry_open === true };
    const head = { name, seat_no: s(r.seat_no) };
    if (r.assessment_mode === "grade_based") {
      // British: entry is a later stage — no grid is built (the screen says so).
      return { ...head, sheet: { ...common, assessment_mode: "grade_based", auto_fill_attainment: false, structure: null, grade_scales: [], rating_scales: [], items: [] } };
    }
    const items = arr(r.subjects).map((value) => {
      const x = rec(value);
      // The row reader keys by student; the pivot keys each row by its subject.
      return { ...liveMarkRowFromWire({ ...x, student_id: studentId, name }), subject_id: s(x.subject_id), subject_name: s(x.name) };
    });
    return { ...head, sheet: { ...common, assessment_mode: "component_based", structure: structureFromSnapshot(snapshot), items } };
  };
}

export function getLiveStudentMarks(exam: Exam, classId: string, studentId: string, termId: string): Promise<CrudResult<LiveStudentMarks>> {
  const query = new URLSearchParams({ class_id: classId, student_id: studentId, term_id: termId, exam_id: exam.id });
  return send("rpStudentEntry", "GET", `erp/exams/student-marks?${query}`, undefined, liveStudentSheetReader(exam));
}

export type SubjectSaveOutcome = { subject_id: string; result: CrudResult<true> };

/**
 * One student's changed subjects, each as its own subject-wise PUT (one-row
 * body), in order. Never all-or-nothing: every subject reports its own
 * outcome so the screen can say which saved and which didn't.
 */
export async function saveLiveStudentSubjectMarks(examId: string, studentId: string, armId: string, rows: StudentSubjectMarkInput[]): Promise<SubjectSaveOutcome[]> {
  const outcomes: SubjectSaveOutcome[] = [];
  for (const row of rows) {
    const body = [
      {
        student_id: studentId,
        present: row.present,
        component_scores: row.component_scores,
        subject_remark: row.subject_remark.trim() ? row.subject_remark : null,
        mark_completed: row.mark_completed,
      },
    ];
    const result = await send("rpStudentEntry", "PUT", marksPath(examId, row.subject_id, armId), body, () => true as const);
    outcomes.push({ subject_id: row.subject_id, result });
  }
  return outcomes;
}
