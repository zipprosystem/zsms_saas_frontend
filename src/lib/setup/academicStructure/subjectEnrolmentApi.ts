import { apiFetch } from "@/lib/api/client";
import { DEV_AUTH_BYPASS } from "@/lib/auth/authBridge";
import type { ClassSubject } from "@/lib/setup/academicStructure/classSubjectsApi";
import { extractErpError } from "@/lib/setup/erpError";
import type { CrudResult } from "@/lib/setup/crudTypes";

/**
 * Real Subject Enrolment API (backend src/modules/subject-enrolments, migration
 * 046). { success, data }, Bearer auth via apiFetch, school_admin only.
 *
 *   GET    {API_BASE}/erp/subject-enrolments?page=&limit=&academic_year_id=
 *          (also student_id / class_subject_id / class_term_id filters)
 *     -> { success: true, data: { items, total, page, limit, has_more } }
 *        Server-paged, limit max 200. Unlike the small Setup lists, a year's
 *        enrolments can exceed 200 (students × electives), and the screen
 *        cross-references every row, so listSubjectEnrolments() walks every
 *        page for the year instead of taking only the first.
 *   POST   {API_BASE}/erp/subject-enrolments { student_id, class_subject_id, class_term_id }
 *     -> 201 { success: true, data: <row> }. ONE pair per call — there is no
 *        batch endpoint, so the Enrol New wizard POSTs per student × elective.
 *   GET    {API_BASE}/erp/subject-enrolments/:id  (unused here)
 *   DELETE {API_BASE}/erp/subject-enrolments/:id -> { deleted: true } (soft delete)
 *   No PUT: enrolment is add/remove only.
 *
 * Row: id, student_id, class_subject_id, class_term_id, academic_year_id,
 * subject_id (the subject master), class_id, created_at, updated_at. The
 * class-arm is NOT stored — the arm comes from the student's Student Term
 * Details row (section_id), as the backend's own roster does.
 *
 * Backend-enforced rules: only ELECTIVE class subjects can be enrolled
 * (Core is rejected); draft students can't be enrolled; the Class Term must
 * belong to the class subject's class and year; the student must have a
 * Student Term Details row for that class + term; (student, class subject,
 * class term) is unique among live rows.
 *
 * CORE AUTO-INHERIT — a student in a class-arm always has the class's CORE
 * subjects. DERIVE-AT-READ: a stored row only ever represents an ELECTIVE;
 * core is computed fresh with getCoreClassSubjectIds() and never written.
 *
 * Error codes (extractErpError):
 *   SUBJECT_ENROLMENT_ALREADY_EXISTS (409) -> POST treated as done (wizard counts it "already enrolled")
 *   SUBJECT_ENROLMENT_NOT_FOUND on DELETE  -> treated as done (already removed)
 *   STUDENT_NOT_FOUND / CLASS_SUBJECT_NOT_FOUND /
 *   CLASS_TERM_NOT_FOUND (404)             -> conflict (stale data), backend message kept
 *   VALIDATION_ERROR (422)                 -> server kind with the backend message + 4xx status
 *                                             (no form fields here — shown in a toast)
 *   FORBIDDEN / 403                        -> forbidden
 *
 * DEV_AUTH_BYPASS: every call returns devBypassUnavailable (the screen
 * already shows its dev-bypass notice — class data is unreachable too).
 */
export type SubjectEnrolment = {
  id: string;
  student_id: string;
  /** Always an ELECTIVE class-subject id — core is never stored, see file header. */
  class_subject_id: string;
  class_term_id: string;
  academic_year_id: string;
  subject_id: string;
  class_id: string;
  created_at: string;
};

export type SubjectEnrolmentInput = {
  student_id: string;
  class_subject_id: string;
  class_term_id: string;
};

export function subjectEnrolmentsQueryKey(yearId: string): readonly unknown[] {
  return ["setup", "subjectEnrolments", yearId];
}

const BASE_PATH = "erp/subject-enrolments";
const PAGE_LIMIT = 200;
/** Safety stop for the page walk (100 × 200 = 20,000 rows for one year). */
const MAX_PAGES = 100;

async function parseBody(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function toResult<T>(response: Response, body: unknown): CrudResult<T> {
  const { code, message } = extractErpError(body);
  const text = message ?? undefined;

  if (
    code === "SUBJECT_ENROLMENT_ALREADY_EXISTS" ||
    code === "SUBJECT_ENROLMENT_NOT_FOUND" ||
    code === "STUDENT_NOT_FOUND" ||
    code === "CLASS_SUBJECT_NOT_FOUND" ||
    code === "CLASS_TERM_NOT_FOUND" ||
    response.status === 404 ||
    response.status === 409
  ) {
    return { ok: false, kind: "conflict", message: text };
  }
  if (code === "FORBIDDEN" || code === "UNAUTHORIZED" || response.status === 403) {
    return { ok: false, kind: "forbidden", message: text };
  }
  // VALIDATION_ERROR / 422 and anything else: the backend's text reaches the toast;
  // the status is kept so a 4xx is never retried as transient.
  // 401 isn't handled here: apiFetch already refreshes / force-logs-out.
  return { ok: false, kind: "server", message: text, status: response.status };
}

/** Pure — the derive-at-read half of CORE AUTO-INHERIT. No store involved. */
export function getCoreClassSubjectIds(classId: string, classSubjects: ClassSubject[]): string[] {
  return classSubjects.filter((cs) => cs.class_id === classId && cs.subject_group === "Core").map((cs) => cs.id);
}

/** A student's full effective subject list for one term: derived core + stored electives. */
export function effectiveSubjectIds(
  studentId: string,
  classId: string,
  classTermId: string,
  classSubjects: ClassSubject[],
  enrolments: SubjectEnrolment[],
): string[] {
  const core = getCoreClassSubjectIds(classId, classSubjects);
  const electives = enrolments
    .filter((row) => row.student_id === studentId && row.class_term_id === classTermId)
    .map((row) => row.class_subject_id);
  return Array.from(new Set([...core, ...electives]));
}

type ListPage = { items: SubjectEnrolment[]; has_more: boolean };

function extractPage(body: unknown): ListPage {
  const data = (body as { data?: { items?: unknown; has_more?: unknown } } | null)?.data;
  return {
    items: Array.isArray(data?.items) ? (data.items as SubjectEnrolment[]) : [],
    has_more: data?.has_more === true,
  };
}

/** Every live enrolment for the academic year (all pages). A fresh tenant gets []. */
export async function listSubjectEnrolments(yearId: string): Promise<CrudResult<SubjectEnrolment[]>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  const rows: SubjectEnrolment[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ page: String(page), limit: String(PAGE_LIMIT), academic_year_id: yearId });
    let response: Response;
    try {
      response = await apiFetch(`${BASE_PATH}?${params.toString()}`, { method: "GET" });
    } catch {
      return { ok: false, kind: "network" };
    }
    const body = await parseBody(response);
    if (!response.ok) return toResult(response, body);

    const { items, has_more } = extractPage(body);
    rows.push(...items);
    if (!has_more || items.length === 0) break;
  }
  return { ok: true, data: rows };
}

const ALREADY_EXISTS = "SUBJECT_ENROLMENT_ALREADY_EXISTS";

/** POST one pair; also hands back the ERP error code so callers can tell "already enrolled" from a stale 404. */
async function postEnrolment(input: SubjectEnrolmentInput): Promise<{ result: CrudResult<SubjectEnrolment>; alreadyExists: boolean }> {
  let response: Response;
  try {
    response = await apiFetch(BASE_PATH, { method: "POST", body: JSON.stringify(input) });
  } catch {
    return { result: { ok: false, kind: "network" }, alreadyExists: false };
  }
  const body = await parseBody(response);
  if (response.ok) {
    const created = (body as { data?: SubjectEnrolment } | null)?.data;
    return {
      result: created ? { ok: true, data: created } : { ok: false, kind: "server", status: response.status },
      alreadyExists: false,
    };
  }
  const { code } = extractErpError(body);
  return { result: toResult(response, body), alreadyExists: code === ALREADY_EXISTS || (code === null && response.status === 409) };
}

/**
 * One elective enrolment. Core class subjects are rejected by the backend.
 * "Already enrolled" (409) counts as success — the row the caller wanted exists.
 */
export async function createSubjectEnrolment(input: SubjectEnrolmentInput): Promise<CrudResult<void>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };
  const { result, alreadyExists } = await postEnrolment(input);
  if (result.ok || alreadyExists) return { ok: true, data: undefined };
  return result;
}

export async function removeSubjectEnrolment(id: string): Promise<CrudResult<void>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${BASE_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    return { ok: false, kind: "network" };
  }
  if (response.ok) return { ok: true, data: undefined };
  const body = await parseBody(response);
  // Already gone (removed elsewhere / stale list) — the caller's goal is met.
  if (extractErpError(body).code === "SUBJECT_ENROLMENT_NOT_FOUND") return { ok: true, data: undefined };
  return toResult(response, body);
}

export type EnrolOutcome = {
  created_count: number;
  /** Pairs the backend already had (409 SUBJECT_ENROLMENT_ALREADY_EXISTS) — skipped, not failed. */
  existing_count: number;
  failed_count: number;
  /** The backend's message for the first failure, if it sent one. */
  first_failure_message: string | null;
};

/** Parallel POSTs in flight at once — keeps a large class from flooding the API. */
const ENROL_CONCURRENCY = 5;

/**
 * Enrol New wizard's submit. No batch endpoint, so one POST per chosen
 * elective per selected student. An already-enrolled pair is skipped (409),
 * not a failure; other failures are counted and don't stop the rest.
 * Core is never written here (it's derived).
 */
export async function enrolStudentsInElectives(input: {
  class_term_id: string;
  student_ids: string[];
  elective_class_subject_ids: string[];
}): Promise<CrudResult<EnrolOutcome>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  const pairs = input.student_ids.flatMap((student_id) =>
    input.elective_class_subject_ids.map((class_subject_id) => ({ student_id, class_subject_id, class_term_id: input.class_term_id })),
  );
  const outcome: EnrolOutcome = { created_count: 0, existing_count: 0, failed_count: 0, first_failure_message: null };

  let next = 0;
  const worker = async () => {
    while (next < pairs.length) {
      const pair = pairs[next];
      next += 1;
      const { result, alreadyExists } = await postEnrolment(pair);
      if (result.ok) {
        outcome.created_count += 1;
      } else if (alreadyExists) {
        outcome.existing_count += 1;
      } else {
        outcome.failed_count += 1;
        if (!outcome.first_failure_message && "message" in result && result.message) {
          outcome.first_failure_message = result.message;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ENROL_CONCURRENCY, pairs.length) }, worker));
  return { ok: true, data: outcome };
}
