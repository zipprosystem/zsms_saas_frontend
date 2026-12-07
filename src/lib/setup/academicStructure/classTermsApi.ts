import { apiFetch } from "@/lib/api/client";
import { DEV_AUTH_BYPASS } from "@/lib/auth/authBridge";
import { extractErpError } from "@/lib/setup/erpError";
import type { CrudResult } from "@/lib/setup/crudTypes";

/**
 * Finalized contract per Muntajir. { success, data }, Bearer auth via
 * apiFetch, ERP error shape { success:false, error:{code,message} } (see
 * erpError.ts) — same conventions as Classes/Class-arms.
 *
 * A term is defined ONCE but APPLIED to multiple classes — each class gets
 * its OWN independent ClassTerm row (own id), editable/deletable
 * separately. There's no "the term" entity distinct from its per-class
 * rows; grouping several classes' rows by term_type is purely a
 * client-side presentation choice (see ClassTermsScreen.tsx), not
 * something the backend models.
 *
 *   POST {API_BASE}/erp/class-terms { academic_year_id, class_ids: [...],
 *     term_name, start_date, end_date, next_term_start_date,
 *     next_term_fee?, term_type }
 *     -> Transactional (all-or-nothing) — creates one independent
 *     ClassTerm per class_id. Response shape still not fully confirmed —
 *     see extractCreatedTerms() below, which accepts several plausible
 *     shapes for the created rows but never treats an unrecognized-yet-
 *     successful (2xx) shape as a failure. A first real attempt did 2xx
 *     but the frontend misread it as an error (the fix here) — reconcile
 *     extractCreatedTerms() to the exact shape once confirmed from
 *     DevTools.
 *   PUT {API_BASE}/erp/class-terms/:id { term_name, start_date, end_date,
 *     next_term_start_date, next_term_fee?, term_type }
 *     -> Edits ONE class's term only. No class_ids/academic_year_id in
 *     this body — a term's class and year aren't reassignable through
 *     this flow (ClassTermsScreen's edit panel shows them as read-only
 *     context instead of form fields).
 *   DELETE {API_BASE}/erp/class-terms/:id
 *   GET {API_BASE}/erp/classes/:classId/terms?page=&limit=&include_inactive=
 *     Per-class, same shape family as Sections (no "all terms for a
 *     school" endpoint) — the Setup screen's merged multi-class view is
 *     built client-side via useQueries, one query per class, exactly like
 *     Class-arms. include_inactive=true is PATTERN-MATCHED from Sections'
 *     own query string, not confirmed for this specific endpoint —
 *     flagged. Fetched for ALL of the year's classes (active AND
 *     inactive), not just active ones — unlike Sections, there's no
 *     CONFIRMED backend limitation here that an inactive class's terms
 *     become invisible, so an existing term on a since-deactivated class
 *     should stay visible/manageable. The CREATE form's "Apply to"
 *     checklist is still scoped to active classes only, per the product
 *     spec (a NEW term shouldn't be applied to an inactive class).
 *
 * ASSESSMENT STRUCTURE (backend 7e1ec0a, Exam v2.5 decision B):
 * `assessment_structure_id` (uuid | null) is on the read model, on POST
 * (ONE id for the whole class_ids batch) and on the partial PUT. It is
 * the ONLY thing that makes General exams exist: once a General class
 * term has a structure, the backend auto-creates its exams (one per
 * component) right after the write — on POST for the new terms, and on a
 * PUT that actually CHANGES the structure. Nothing is ever inferred from
 * the default structure. The id must be an active structure of the
 * class's mode (409 EXAM_MODE_MISMATCH: a British class can't take a
 * General structure), and once a term has exams its structure is locked
 * (409 CLASS_TERM_STRUCTURE_LOCKED — delete the exams first). The
 * post-write auto-create never fails the request: a term whose existing
 * General exams aren't linked to a component is skipped server-side
 * (GENERAL_EXAMS_NOT_COMPONENT_LINKED is only returned by the strict POST
 * erp/exams/auto-create, which this app doesn't call).
 *
 * Error codes: DUPLICATE_NAME (flagged as uncertain whether this even
 * applies to term_name — included defensively, harmless if it never
 * fires) -> `term_name` field. CLASS_NOT_FOUND / CLASS_INACTIVE (on
 * create, against the class_ids array) -> general banner, not a specific
 * field — with class_ids being an array, the response doesn't tell us
 * which selected class was the problem. TERM_NOT_FOUND (GUESSED, by
 * analogy to Sections' SECTION_NOT_FOUND — unconfirmed) -> conflict
 * (stale row). VALIDATION_ERROR -> general banner. Any other/missing code
 * falls back to plain status-code classification, same defensive pattern
 * as every other Setup service.
 */
export type TermType = "First" | "Second" | "Third";

export type ClassTerm = {
  id: string;
  class_id: string;
  academic_year_id: string;
  term_name: string;
  start_date: string;
  end_date: string;
  next_term_start_date: string;
  next_term_fee: number | null;
  term_type: TermType;
  /** The term's assessment structure (General classes); null = none, so no General exams yet. */
  assessment_structure_id: string | null;
};

export type ClassTermCreateInput = {
  academic_year_id: string;
  class_ids: string[];
  term_name: string;
  start_date: string;
  end_date: string;
  next_term_start_date: string;
  next_term_fee: number | null;
  term_type: TermType;
  /** Omitted = none (British classes, or none picked). One id for every class in the batch. */
  assessment_structure_id?: string;
};

export type ClassTermUpdateInput = {
  term_name: string;
  start_date: string;
  end_date: string;
  next_term_start_date: string;
  next_term_fee: number | null;
  term_type: TermType;
  /** Sent only when it CHANGES (a change creates the General exams); omitted = keep the stored one. */
  assessment_structure_id?: string | null;
};

/** Structure-related codes a screen tells apart (CrudResult conflict `code`). */
export const CLASS_TERM_STRUCTURE_CODES = {
  locked: "CLASS_TERM_STRUCTURE_LOCKED",
  notComponentLinked: "GENERAL_EXAMS_NOT_COMPONENT_LINKED",
  modeMismatch: "EXAM_MODE_MISMATCH",
  structureNotFound: "ASSESSMENT_STRUCTURE_NOT_FOUND",
} as const;

const STRUCTURE_CONFLICT_CODES = new Set<string>(Object.values(CLASS_TERM_STRUCTURE_CODES));

/** Shared by the useQueries construction in ClassTermsScreen.tsx and every post-mutation invalidateQueries call, so they can never drift apart. */
export function classTermsQueryKey(classId: string): readonly unknown[] {
  return ["setup", "classTerms", "class", classId];
}

/**
 * ClassTerm has no is_active/is_current flag — "the active term" is always
 * computed client-side as whichever term's [start_date, end_date] window
 * contains today. Shared by the Add Student wizard's Step 1 default and
 * the Student Term Details create form's default — one definition so the
 * two can't drift.
 */
export function findActiveClassTerm(terms: ClassTerm[]): ClassTerm | null {
  const today = new Date().toISOString().slice(0, 10);
  return terms.find((term) => term.start_date <= today && today <= term.end_date) ?? null;
}

const CLASS_TERMS_PATH = "erp/class-terms";

function classTermsForClassPath(classId: string): string {
  return `erp/classes/${encodeURIComponent(classId)}/terms`;
}

async function parseBody(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function toResult<T>(response: Response, body: unknown): CrudResult<T> {
  const { code, message } = extractErpError(body);

  if (code === "DUPLICATE_NAME") {
    return { ok: false, kind: "validation", errors: [{ field: "term_name", message: message ?? undefined }] };
  }
  if (code === "CLASS_NOT_FOUND" || code === "CLASS_INACTIVE" || code === "TERM_NOT_FOUND") {
    return { ok: false, kind: "conflict", message: message ?? undefined };
  }
  if (code && STRUCTURE_CONFLICT_CODES.has(code)) {
    return { ok: false, kind: "conflict", message: message ?? undefined, code };
  }
  if (code === "FORBIDDEN" || code === "UNAUTHORIZED") {
    return { ok: false, kind: "forbidden", message: message ?? undefined };
  }
  if (code === "VALIDATION_ERROR") {
    return { ok: false, kind: "server", message: message ?? undefined, status: response.status };
  }

  if (response.status === 403) return { ok: false, kind: "forbidden" };
  if (response.status === 409) return { ok: false, kind: "conflict", message: message ?? undefined };
  if (response.status === 422) return { ok: false, kind: "validation", errors: [] };
  // 401 isn't handled here: apiFetch already retries once via /auth/refresh
  // and force-logs-out + redirects to /login on failure, same as every
  // other authenticated call in this app.
  return { ok: false, kind: "server", message: message ?? undefined, status: response.status };
}

/** Rows are used as sent, plus a null structure when a row has none (never undefined). */
function normalizeTerm(row: ClassTerm): ClassTerm {
  return { ...row, assessment_structure_id: row.assessment_structure_id ?? null };
}

function extractTermList(body: unknown): ClassTerm[] {
  const items = (body as { data?: { items?: unknown } } | null)?.data?.items;
  return Array.isArray(items) ? (items as ClassTerm[]).map(normalizeTerm) : [];
}

/** The queryFn for each of useQueries' per-class queries in ClassTermsScreen.tsx. */
export async function fetchTermsForClass(classId: string): Promise<CrudResult<ClassTerm[]>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${classTermsForClassPath(classId)}?page=1&limit=200&include_inactive=true`, {
      method: "GET",
    });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (response.ok) return { ok: true, data: extractTermList(body) };
  return toResult(response, body);
}

// BUG FIX (Matthew, confirmed via DevTools): the original version fell
// through to `{ok:false, kind:"server"}` whenever `data` wasn't a
// non-empty bare array — but the create had already succeeded server-side
// (a retry 409s as DUPLICATE, proving it), so this showed a false "Something
// went wrong" for a request that actually worked. `response.ok` (2xx) is
// the ONLY thing that determines success now; the rows themselves are a
// best-effort extraction across a few plausible shapes, never a reason to
// report failure. FLAGGED: exact shape still unconfirmed pending the real
// POST response — reconcile extractCreatedTerms() once known.
function extractCreatedTerms(body: unknown): ClassTerm[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (Array.isArray(data)) return data as ClassTerm[];
  if (data && typeof data === "object") {
    const items = (data as { items?: unknown }).items;
    if (Array.isArray(items)) return items as ClassTerm[];
    const created = (data as { created?: unknown }).created;
    if (Array.isArray(created)) return created as ClassTerm[];
  }
  return [];
}

export async function createClassTerms(data: ClassTermCreateInput): Promise<CrudResult<ClassTerm[]>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(CLASS_TERMS_PATH, { method: "POST", body: JSON.stringify(data) });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (!response.ok) return toResult(response, body);
  // Success regardless of whether the rows parsed — the caller
  // (ClassTermsScreen.handleSave) invalidates every selected class's term
  // query either way, so the list refetches and shows the real,
  // authoritative state even if this returns an empty array here.
  return { ok: true, data: extractCreatedTerms(body) };
}

export async function updateClassTerm(id: string, data: ClassTermUpdateInput): Promise<CrudResult<ClassTerm>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${CLASS_TERMS_PATH}/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (!response.ok) return toResult(response, body);
  const updated = (body as { data?: ClassTerm } | null)?.data;
  if (!updated) return { ok: false, kind: "server" };
  return { ok: true, data: normalizeTerm(updated) };
}

/**
 * The existing-terms "Set structure" action: a partial PUT carrying ONLY
 * assessment_structure_id. On a General term the backend creates the
 * term's exams from it straight after (see the header).
 */
export async function setClassTermStructure(id: string, structureId: string): Promise<CrudResult<ClassTerm>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${CLASS_TERMS_PATH}/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ assessment_structure_id: structureId }),
    });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (!response.ok) return toResult(response, body);
  const updated = (body as { data?: ClassTerm } | null)?.data;
  if (!updated) return { ok: false, kind: "server" };
  return { ok: true, data: normalizeTerm(updated) };
}

export async function removeClassTerm(id: string): Promise<CrudResult<void>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${CLASS_TERMS_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    return { ok: false, kind: "network" };
  }

  if (response.ok) return { ok: true, data: undefined };
  const body = await parseBody(response);
  return toResult(response, body);
}
