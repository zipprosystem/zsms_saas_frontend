import type { CrudResult } from "@/lib/setup/crudTypes";
import type { AssessmentMode } from "@/lib/setup/assessmentConfiguration/assessmentStructure";
import { academicYearsService } from "@/lib/setup/academicStructure/academicYearsApi";
import { schoolTypesService } from "@/lib/setup/academicStructure/schoolTypesApi";
import { entryOptionsFromWire, examFromWire, examSender, examUsesMock } from "@/lib/exam/examApi";
import type { Exam, ExamKind, ExamScheduleEntry } from "@/lib/exam/examTypes";

const send = examSender("examList");

/**
 * Academics › Exam › List — the class cards and the Create / Edit Exam
 * wizard. Its own exam domain (EXAM_LIVE.examList in examApi.ts): LIVE on
 * a tenant, the mock under DEV_AUTH_BYPASS. Every other exam screen keeps
 * its own flag (still mock), so exams created here don't show on the mock
 * marks / Grade Book / Report Progression screens until those go live.
 *
 * The screen reads ONE ACADEMIC YEAR at a time (getExamListYear: its
 * classes, terms and every exam, drafts included for exam managers) and
 * filters / pages the class cards client-side (buildClassCards) — a year
 * holds a few hundred exams at most.
 *
 * LIVE — deployed backend contract (src/modules/exams, read via gh
 * 2026-12-03). Envelope { success, data }; lists { items, total, page,
 * limit (≤ 200), has_more }. Terms are CLASS TERMS: every class has its
 * own term rows (class_terms.id), so an exam's term_id is its class
 * term's id.
 *   GET  erp/exams/class-cards?academic_year_id=&page=&limit=
 *        -> one card per CLASS TERM: { class_id, class_name, school_type_id,
 *           academic_year_id, academic_year_name, term_id, term_name,
 *           term_type (First|Second|Third), assessment_mode,
 *           chips: { ca_half_term, exam_end_of_term } }   (no q / category)
 *   GET  erp/exams?academic_year_id=|term_id=|class_id=&page=&limit=
 *        -> exams: { id, academic_year_id, class_id, term_id, name, kind
 *           (ca|exam), assessment_mode, assessment_component_id, report_variant,
 *           lifecycle_status (draft|active), status (open|locked|published —
 *           marks entry, not the lifecycle), show_grade_book, show_va,
 *           is_auto_created, exam_title, result_title, duration_minutes,
 *           start_date, end_date, report_date, timetable[] }
 *        Drafts only for exam managers (school_admin / examinations.manage).
 *   GET  erp/exams/form-options?class_id=&term_id=
 *        -> { class_id, assessment_mode, duration_minutes_default,
 *           report_variants, subjects: [{ id, name, subject_group,
 *           is_elective }], terms: [class terms], components: [{ id, name,
 *           category, display_order }] }   (no max, no taken ids — a
 *           component is taken when an exam of that class term has it)
 *   POST erp/exams   { academic_year_id, term_id, class_id, name, kind,
 *        assessment_component_id (General), report_variant (British),
 *        show_grade_book, show_va, exam_title, result_title,
 *        duration_minutes, start_date, end_date, report_date } -> the exam,
 *        ALWAYS lifecycle "draft". Optional fields are omitted, never null.
 *   PUT  erp/exams/:id   the same editable fields (null clears a wizard
 *        field; an ACTIVE exam can't clear them). Never sends
 *        lifecycle_status: draft -> active is POST .../complete only.
 *        kind / assessment_component_id lock once marks exist (422
 *        exam_fields_locked); re-sending the stored value is not a change.
 *   PUT  erp/exams/:id/schedule   { timetable: [{ subject_id, date,
 *        start_time, end_time }] }   ([] clears; lifecycle kept)
 *   POST erp/exams/:id/complete   the ONLY draft -> active; needs the
 *        exam-management credential and exam_title, result_title, the
 *        three dates and the duration (+ General: the component).
 *   DELETE erp/exams/:id   409 exam_has_marks once marks exist.
 *   Errors surface the backend's message: 422 exam_not_active, 403
 *   exam_class_mismatch, 409 exam_has_marks, 422 exam_fields_locked,
 *   422 VALIDATION_ERROR ("field: message"), 409 EXAM_ALREADY_EXISTS /
 *   DUPLICATE_NAME.
 * The wizard's one title ("Exam Title") is sent as both name and
 * exam_title. Cutoffs (entry_closes_on) live in Cutoff Management — null
 * here. Auto-create is backend-triggered (term + structure); not called.
 *
 * MOCK (dev bypass) — the PROPOSED shapes examListMock.ts answers:
 *   GET erp/exams/entry-options?academic_year_id= (years + year terms)
 *   GET erp/exams/class-cards?academic_year_id=&page=&limit=
 *       -> { items: [{ class_id, class_name, assessment_mode,
 *            school_type_id|null, school_type_name|null,
 *            counts: { ca: { active, total }, exam: { active, total } },
 *            exams: [Exam] }], total, page, limit, has_more }
 *       (also takes term_id / class_id / category / q — unused now that
 *       the screen filters client-side)
 *   GET erp/exams/form-options?class_id=&term_id=
 *       -> { class_id, assessment_mode, components: [{ id, name, category,
 *            max }], taken_component_ids, subjects: [{ id, name, elective }] }
 *   POST erp/exams  body ExamInput -> the exam, status "draft"
 *   PUT  erp/exams/:id  body ExamInput -> the exam (status kept)
 *   PUT  erp/exams/:id/schedule  body { schedule: [...] }
 *   POST erp/exams/:id/complete -> status "active"
 *   DELETE erp/exams/:id -> 409 exam_has_marks when marks exist
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ExamCategoryCount = { active: number; total: number };

/** One class card on the Exam List page. */
export type ExamClassCard = {
  class_id: string;
  class_name: string;
  assessment_mode: AssessmentMode;
  school_type_id: string | null;
  school_type_name: string | null;
  counts: Record<ExamKind, ExamCategoryCount>;
  exams: Exam[];
};

export type ExamClassCardsPage = { items: ExamClassCard[]; total: number; page: number; limit: number; has_more: boolean };

export type ExamYearOption = { id: string; name: string; is_current: boolean };

/** The session picker: every academic year + the one to start on. */
export type ExamYears = { academic_year_id: string; years: ExamYearOption[] };

export type ExamListTerm = {
  id: string;
  name: string;
  /** The class this term belongs to (live class terms); null = every class (mock year terms). */
  class_id: string | null;
  /** The same term across classes, for the Term filter: live term_type (First…), mock the term id. */
  key: string;
};

export type ExamListClass = {
  id: string;
  name: string;
  assessment_mode: AssessmentMode;
  school_type_id: string | null;
  school_type_name: string | null;
};

/** One academic year on the Exam List: its classes, terms and every exam (drafts included for managers). */
export type ExamListYear = { academic_year_id: string; classes: ExamListClass[]; terms: ExamListTerm[]; exams: Exam[] };

export type ExamInput = Pick<
  Exam,
  | "category"
  | "academic_year_id"
  | "term_id"
  | "class_id"
  | "name"
  | "result_title"
  | "start_date"
  | "end_date"
  | "duration_minutes"
  | "report_date"
  | "report_variant"
  | "component_ids"
  | "show_grade_book"
  | "show_va"
>;

/** max: the component's mark ceiling — null when the backend doesn't send it (live). */
export type ExamFormComponent = { id: string; name: string; category: ExamKind; max: number | null };

export type ExamFormSubject = { id: string; name: string; elective: boolean };

export type ExamFormOptions = {
  class_id: string;
  assessment_mode: AssessmentMode;
  components: ExamFormComponent[];
  /** Components another exam of this class term already covers — can't be picked twice. */
  taken_component_ids: string[];
  /** Every subject the class takes (core + elective, all arms) — the exam timetable's rows. */
  subjects: ExamFormSubject[];
};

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

function modeOf(value: unknown): AssessmentMode {
  return value === "grade_based" ? "grade_based" : "component_based";
}

/** A live exam row, read into the app's Exam (the shape examFromWire reads). */
export function liveExamFromWire(value: unknown): Exam {
  const r = rec(value);
  const mode = modeOf(r.assessment_mode);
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

type WirePage<T> = { items: T[]; has_more: boolean };

function pageFromWire<T>(read: (item: unknown) => T): (data: unknown) => WirePage<T> {
  return (data) => {
    const r = rec(data);
    return { items: arr(r.items).map(read), has_more: r.has_more === true };
  };
}

/** Safety stop for the page walks (200 per page). */
const MAX_PAGES = 50;

/** Every page of a list endpoint (`path` already carries its filters). */
async function walk<T>(path: string, limit: number, read: (item: unknown) => T): Promise<CrudResult<T[]>> {
  const items: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const joiner = path.includes("?") ? "&" : "?";
    const result = await send("GET", `${path}${joiner}page=${page}&limit=${limit}`, undefined, pageFromWire(read));
    if (!result.ok) return result;
    items.push(...result.data.items);
    if (!result.data.has_more || result.data.items.length === 0) break;
  }
  return { ok: true, data: items };
}

// ---------------------------------------------------------------------------
// Years + one year's data
// ---------------------------------------------------------------------------

export function getExamYears(): Promise<CrudResult<ExamYears>> {
  return examUsesMock("examList") ? mockYears() : liveYears();
}

async function mockYears(): Promise<CrudResult<ExamYears>> {
  const result = await send("GET", "erp/exams/entry-options", undefined, entryOptionsFromWire);
  if (!result.ok) return result;
  return { ok: true, data: { academic_year_id: result.data.academic_year_id, years: result.data.years } };
}

async function liveYears(): Promise<CrudResult<ExamYears>> {
  const result = await academicYearsService.list();
  if (!result.ok) return result;
  const years = [...result.data]
    .sort((a, b) => b.start_date.localeCompare(a.start_date) || a.name.localeCompare(b.name))
    .map((year) => ({ id: year.id, name: year.name, is_current: year.is_active }));
  return { ok: true, data: { academic_year_id: years.find((year) => year.is_current)?.id ?? years[0]?.id ?? "", years } };
}

export function getExamListYear(yearId: string): Promise<CrudResult<ExamListYear>> {
  return examUsesMock("examList") ? mockListYear(yearId) : liveListYear(yearId);
}

async function mockListYear(yearId: string): Promise<CrudResult<ExamListYear>> {
  const year = encodeURIComponent(yearId);
  const [options, cards] = await Promise.all([
    send("GET", `erp/exams/entry-options?academic_year_id=${year}`, undefined, entryOptionsFromWire),
    walk(`erp/exams/class-cards?academic_year_id=${year}`, 100, (item) => {
      const r = rec(item);
      return {
        cls: {
          id: s(r.class_id),
          name: s(r.class_name),
          assessment_mode: modeOf(r.assessment_mode),
          school_type_id: optText(r.school_type_id),
          school_type_name: optText(r.school_type_name),
        } satisfies ExamListClass,
        exams: arr(r.exams).map(examFromWire),
      };
    }),
  ]);
  if (!options.ok) return options;
  if (!cards.ok) return cards;
  return {
    ok: true,
    data: {
      academic_year_id: yearId,
      classes: cards.data.map((card) => card.cls).filter((cls) => cls.id),
      terms: options.data.terms.map((term) => ({ id: term.id, name: term.name, class_id: null, key: term.id })),
      exams: cards.data.flatMap((card) => card.exams),
    },
  };
}

type LiveClassTermCard = {
  class_id: string;
  class_name: string;
  school_type_id: string | null;
  term_id: string;
  term_name: string;
  term_type: string;
  assessment_mode: AssessmentMode;
};

const TERM_ORDER: Record<string, number> = { First: 1, Second: 2, Third: 3 };

async function liveListYear(yearId: string): Promise<CrudResult<ExamListYear>> {
  const year = encodeURIComponent(yearId);
  const [cards, exams, schoolTypes] = await Promise.all([
    walk(`erp/exams/class-cards?academic_year_id=${year}`, 200, (item): LiveClassTermCard => {
      const r = rec(item);
      return {
        class_id: s(r.class_id),
        class_name: s(r.class_name),
        school_type_id: optText(r.school_type_id),
        term_id: s(r.term_id),
        term_name: s(r.term_name),
        term_type: s(r.term_type),
        assessment_mode: modeOf(r.assessment_mode),
      };
    }),
    walk(`erp/exams?academic_year_id=${year}`, 200, liveExamFromWire),
    schoolTypesService.list(),
  ]);
  if (!cards.ok) return cards;
  if (!exams.ok) return exams;
  // A School Type name is display-only — the cards still load without it.
  const typeNames = new Map(schoolTypes.ok ? schoolTypes.data.map((type) => [type.id, type.name]) : []);

  const classes = new Map<string, ExamListClass>();
  for (const card of cards.data) {
    if (!card.class_id || classes.has(card.class_id)) continue;
    classes.set(card.class_id, {
      id: card.class_id,
      name: card.class_name,
      assessment_mode: card.assessment_mode,
      school_type_id: card.school_type_id,
      school_type_name: card.school_type_id ? (typeNames.get(card.school_type_id) ?? null) : null,
    });
  }
  const terms = cards.data
    .filter((card) => card.term_id)
    .sort((a, b) => (TERM_ORDER[a.term_type] ?? 9) - (TERM_ORDER[b.term_type] ?? 9))
    .map((card) => ({ id: card.term_id, name: card.term_name, class_id: card.class_id, key: card.term_type || card.term_id }));
  const termRank = new Map(terms.map((term, index) => [term.id, index]));
  return {
    ok: true,
    data: {
      academic_year_id: yearId,
      classes: Array.from(classes.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
      terms,
      // Term order, then CA before Exam (the backend orders by term id, not term order).
      exams: [...exams.data].sort(
        (a, b) => (termRank.get(a.term_id) ?? 999) - (termRank.get(b.term_id) ?? 999) || Number(a.category === "exam") - Number(b.category === "exam"),
      ),
    },
  };
}

/** The terms a class can pick: its own class terms (live) or the year's terms (mock). */
export function termsOfClass(terms: ExamListTerm[], classId: string): ExamListTerm[] {
  return terms.filter((term) => term.class_id === null || term.class_id === classId);
}

export type ExamCardFilters = { termKey: string; classId: string; category: ExamKind | ""; q: string; page: number; limit: number };

/**
 * The List page's cards from one year — one per class. termKey / category
 * narrow the exams on each card (and its counts); q matches the class name
 * (keeps every term) or a term name (keeps just those terms).
 */
export function buildClassCards(year: ExamListYear, filters: ExamCardFilters): ExamClassCardsPage {
  const q = filters.q.trim().toLowerCase();
  const cards = year.classes
    .filter((cls) => !filters.classId || cls.id === filters.classId)
    .flatMap((cls): ExamClassCard[] => {
      const classMatch = !q || cls.name.toLowerCase().includes(q);
      const termIds = new Set(
        termsOfClass(year.terms, cls.id)
          .filter((term) => (!filters.termKey || term.key === filters.termKey) && (classMatch || term.name.toLowerCase().includes(q)))
          .map((term) => term.id),
      );
      if (termIds.size === 0) return [];
      const exams = year.exams.filter((exam) => exam.class_id === cls.id && termIds.has(exam.term_id) && (!filters.category || exam.category === filters.category));
      if (!classMatch && exams.length === 0) return [];
      const count = (kind: ExamKind): ExamCategoryCount => {
        const ofKind = exams.filter((exam) => exam.category === kind);
        return { active: ofKind.filter((exam) => exam.status === "active").length, total: ofKind.length };
      };
      return [
        {
          class_id: cls.id,
          class_name: cls.name,
          assessment_mode: cls.assessment_mode,
          school_type_id: cls.school_type_id,
          school_type_name: cls.school_type_name,
          counts: { ca: count("ca"), exam: count("exam") },
          exams,
        },
      ];
    });
  const start = (filters.page - 1) * filters.limit;
  return { items: cards.slice(start, start + filters.limit), total: cards.length, page: filters.page, limit: filters.limit, has_more: start + filters.limit < cards.length };
}

// ---------------------------------------------------------------------------
// Wizard
// ---------------------------------------------------------------------------

export function getExamFormOptions(classId: string, termId: string): Promise<CrudResult<ExamFormOptions>> {
  const query = new URLSearchParams({ class_id: classId, term_id: termId });
  if (examUsesMock("examList")) {
    return send("GET", `erp/exams/form-options?${query}`, undefined, (data) => {
      const r = rec(data);
      return {
        class_id: s(r.class_id),
        assessment_mode: modeOf(r.assessment_mode),
        components: arr(r.components).map((item) => {
          const c = rec(item);
          return { id: s(c.id), name: s(c.name), category: c.category === "ca" ? "ca" : "exam", max: typeof c.max === "number" ? c.max : null } satisfies ExamFormComponent;
        }),
        taken_component_ids: arr(r.taken_component_ids).filter((id): id is string => typeof id === "string"),
        subjects: arr(r.subjects).map((item) => {
          const c = rec(item);
          return { id: s(c.id), name: s(c.name), elective: c.elective === true };
        }),
      };
    });
  }
  return liveFormOptions(classId, termId, query);
}

async function liveFormOptions(classId: string, termId: string, query: URLSearchParams): Promise<CrudResult<ExamFormOptions>> {
  const examsQuery = new URLSearchParams({ class_id: classId, term_id: termId });
  const [options, termExams] = await Promise.all([
    send("GET", `erp/exams/form-options?${query}`, undefined, (data) => rec(data)),
    walk(`erp/exams?${examsQuery}`, 200, liveExamFromWire),
  ]);
  if (!options.ok) return options;
  if (!termExams.ok) return termExams;
  const r = options.data;
  return {
    ok: true,
    data: {
      class_id: s(r.class_id),
      assessment_mode: modeOf(r.assessment_mode),
      components: arr(r.components).map((item) => {
        const c = rec(item);
        return { id: s(c.id), name: s(c.name), category: c.category === "ca" ? "ca" : "exam", max: null } satisfies ExamFormComponent;
      }),
      taken_component_ids: termExams.data.flatMap((exam) => exam.component_ids ?? []),
      subjects: arr(r.subjects).map((item) => {
        const c = rec(item);
        return { id: s(c.id), name: s(c.name), elective: c.is_elective === true || c.subject_group === "Elective" };
      }),
    },
  };
}

/** The editable fields, as the backend names them (null = clear; the POST omits nulls). */
function liveFields(input: ExamInput): Record<string, unknown> {
  const british = input.report_variant !== null;
  return {
    name: input.name,
    kind: input.category,
    // The wizard's one title is the exam's name AND its exam_title (complete requires exam_title).
    exam_title: input.name,
    result_title: input.result_title,
    duration_minutes: input.duration_minutes,
    start_date: input.start_date,
    end_date: input.end_date,
    report_date: input.report_date,
    ...(british ? { report_variant: input.report_variant } : {}),
    ...(input.component_ids?.[0] ? { assessment_component_id: input.component_ids[0] } : {}),
    show_grade_book: input.show_grade_book,
    show_va: input.show_va,
  };
}

function withoutNulls(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null && value !== undefined));
}

/** Create — always a DRAFT; complete it to make it scoreable. */
export function createExam(input: ExamInput): Promise<CrudResult<Exam>> {
  if (examUsesMock("examList")) return send("POST", "erp/exams", input, examFromWire);
  const body = withoutNulls({ academic_year_id: input.academic_year_id, term_id: input.term_id, class_id: input.class_id, ...liveFields(input) });
  return send("POST", "erp/exams", body, liveExamFromWire);
}

const CLEARABLE = ["result_title", "duration_minutes", "start_date", "end_date", "report_date"] as const;

/**
 * Edit Step 1 — the lifecycle is kept (never sent). A null is sent only to
 * CLEAR a field that has a value: an auto-created exam is active with these
 * fields empty, and re-sending its nulls would read as clearing them (422).
 */
export function updateExam(exam: Exam, input: ExamInput): Promise<CrudResult<Exam>> {
  const path = `erp/exams/${encodeURIComponent(exam.id)}`;
  if (examUsesMock("examList")) return send("PUT", path, input, examFromWire);
  const body = liveFields(input);
  for (const field of CLEARABLE) {
    if (body[field] === null && exam[field] === null) delete body[field];
  }
  return send("PUT", path, body, liveExamFromWire);
}

/** Step 2: replace the exam's timetable (status kept). */
export function saveExamSchedule(examId: string, schedule: ExamScheduleEntry[]): Promise<CrudResult<Exam>> {
  const path = `erp/exams/${encodeURIComponent(examId)}/schedule`;
  if (examUsesMock("examList")) return send("PUT", path, { schedule }, examFromWire);
  return send("PUT", path, { timetable: schedule }, liveExamFromWire);
}

/** Step 2 done — the exam becomes active (scoreable). The only draft -> active path. */
export function completeExam(examId: string): Promise<CrudResult<Exam>> {
  return send("POST", `erp/exams/${encodeURIComponent(examId)}/complete`, {}, examUsesMock("examList") ? examFromWire : liveExamFromWire);
}

/** Delete — refused (409 exam_has_marks) once the exam holds marks. */
export function deleteExam(examId: string): Promise<CrudResult<void>> {
  return send("DELETE", `erp/exams/${encodeURIComponent(examId)}`, undefined, () => undefined);
}
