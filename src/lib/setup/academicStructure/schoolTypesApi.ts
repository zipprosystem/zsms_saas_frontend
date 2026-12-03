import { apiFetch } from "@/lib/api/client";
import { DEV_AUTH_BYPASS } from "@/lib/auth/authBridge";
import { extractErpError } from "@/lib/setup/erpError";
import type { CrudResult, CrudService } from "@/lib/setup/crudTypes";
import {
  REPORT_LOGO_LIVE,
  SCHOOL_TYPE_ASSIGNMENTS_LIVE,
  assignmentsFromWire,
  deleteMockAssignments,
  deletePendingReportLogo,
  loadMockAssignments,
  loadPendingReportLogo,
  saveMockAssignments,
  savePendingReportLogo,
  type SchoolTypeAssignments,
} from "@/lib/setup/academicStructure/schoolTypeAssignments";
import { devCreate, devList, devRemove, devUpdate } from "@/lib/setup/academicStructure/schoolTypesDevMock";

/**
 * Finalized contract per Muntajir: { success, data }, Bearer auth via
 * apiFetch. No is_active — same confirmed correction as Award Bodies.
 *
 *   GET {API_BASE}/erp/school-types?page=&limit=
 *     -> { success: true, data: { items: [...], total, page, limit, has_more } }
 *        Paginated (default limit 50, max 200) — fetched once with
 *        limit=200 and searched/paginated client-side, same reasoning and
 *        accepted limitation as Award Bodies/Academic Years.
 *        The contract also accepts an optional `academic_year_id` filter —
 *        deliberately NOT passed here. School Types are a structural,
 *        year-independent categorisation of the school (Creche/JSS/SSS…),
 *        not data scoped to a particular session the way Classes likely
 *        are (hence "active classes only" on this entity's own `classes`
 *        field below) — confirmed with Matthew.
 *   POST/PUT {API_BASE}/erp/school-types[/:id] { name, award_body_ids, description? }
 *     -> { success: true, data: <entity> } directly, never wrapped in items.
 *     award_body_ids is MANY-TO-MANY (a school type can have multiple
 *     award bodies) — the earlier single required award_body_id is
 *     deprecated, never sent/read here. Requiring at least one selection is
 *     an ASSUMPTION carried over from the earlier single-required contract
 *     (Muntajir hasn't explicitly said whether m2m still requires ≥1) —
 *     reconcile if he says it's actually optional.
 *   DELETE {API_BASE}/erp/school-types/:id
 *
 * Response entity includes `award_bodies` (the nested Award Body objects,
 * plural) and `classes` (this school type's classes) alongside
 * `award_body_ids` itself — the card reads award_bodies[].name directly
 * rather than looking them up client-side. The deprecated singular
 * `award_body_id`/`award_body` fields, if the backend still sends them,
 * are ignored entirely. `classes`' exact shape is an ASSUMPTION (only "the
 * active ones show as chips" was specified, not confirmed field-by-field)
 * — reconcile once a real payload is seen.
 *
 * Error body shape (all non-2xx responses): { success:false, error:{ code,
 * message } } — see erpError.ts. Known codes handled below (unchanged from
 * the single-award-body contract, just retargeted to the `award_body_ids`
 * field instead of `award_body_id`):
 *   DUPLICATE_NAME         -> validation error on the `name` field
 *   AWARD_BODY_REQUIRED    -> validation error on the `award_body_ids` field
 *   AWARD_BODY_NOT_FOUND   -> validation error on the `award_body_ids` field
 *                             (a stale/deleted award body was selected)
 *   SCHOOL_TYPE_HAS_CLASSES -> 409 delete conflict, item NOT removed
 *                              locally, backend message surfaced as-is
 *   SCHOOL_TYPE_NOT_FOUND  -> conflict (stale row)
 * Assignment / report-field codes (backend academics.service.ts,
 * result-templates / id-card-templates / staff services):
 *   RESULT_TEMPLATE_REQUIRED | _NOT_AVAILABLE | _NOT_FOUND -> `result_template_id` field
 *   SCHOOL_TYPE_SIGNER_XOR  -> both signatory fields (Head Teacher OR Principal, not both)
 *   STAFF_NOT_FOUND         -> the signatory field whose id the message names, else banner
 *   ID_CARD_TEMPLATE_KIND_MISMATCH -> the card field its message names ("…as the student/staff template")
 *   ID_CARD_TEMPLATE_NOT_FOUND / _INACTIVE -> the one card that was set; banner if both were
 *   VALIDATION_ERROR (422)  -> "path: msg; path: msg" split onto form fields, else banner
 * Any other/missing code falls back to the plain status-code classification
 * (403/404/409/422/else), same defensive pattern as Academic Years.
 *
 * TEMPLATE ASSIGNMENTS + REPORT IDENTITY — LIVE (SCHOOL_TYPE_ASSIGNMENTS_LIVE).
 * POST/PUT also carry result_template_id, student_id_card_template_id,
 * staff_id_card_template_id, report_display_name, motto, mission_statement,
 * auto_fill_attainment_default (the backend's accepted alias of its
 * auto_fill_from_grade_book_default column), head_teacher_staff_id,
 * principal_staff_id; the response entity returns them all and they're read
 * from it. PUT omits result_template_id when it's empty (the backend
 * rejects null there — an assignment can be replaced, never cleared).
 * report_logo_file_id is PENDING BACKEND: never sent, kept in this browser
 * and merged on read (see schoolTypeAssignments.ts, REPORT_LOGO_LIVE).
 *
 * DEV_AUTH_BYPASS: list/create/update/remove fall back to a throwaway
 * localStorage mock (schoolTypesDevMock.ts) instead of returning
 * devBypassUnavailable, with all ten assignment fields in the mock
 * side-store (the exam mock reads them from there) — local-only scaffolding.
 */
export type SchoolTypeClass = {
  id: string;
  name: string;
  is_active: boolean;
};

type SchoolTypeBase = {
  id: string;
  name: string;
  award_body_ids: string[];
  award_bodies: Array<{ id: string; name: string; description: string | null }>;
  description: string | null;
  classes: SchoolTypeClass[];
};

export type SchoolType = SchoolTypeBase & SchoolTypeAssignments;

type SchoolTypeBaseInput = {
  name: string;
  award_body_ids: string[];
  description: string | null;
};

export type SchoolTypeInput = SchoolTypeBaseInput & SchoolTypeAssignments;

/** What the real POST/PUT body carries: everything except the pending-backend report logo. */
type SchoolTypeWireInput = SchoolTypeBaseInput &
  Omit<SchoolTypeAssignments, "report_logo_file_id" | "result_template_id"> & { result_template_id?: string | null };

const BASE_PATH = "erp/school-types";

async function parseBody(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

/** The form's field keys (SchoolTypesScreen) — a backend VALIDATION_ERROR path naming one is shown on that field. */
const FORM_FIELDS = new Set([
  "name",
  "award_body_ids",
  "description",
  "result_template_id",
  "student_id_card_template_id",
  "staff_id_card_template_id",
  "report_display_name",
  "motto",
  "mission_statement",
  "auto_fill_attainment_default",
  "head_teacher_staff_id",
  "principal_staff_id",
]);

/** Backend paths that name a form field differently. */
const FIELD_ALIASES: Record<string, string> = {
  auto_fill_from_grade_book_default: "auto_fill_attainment_default",
  award_body_id: "award_body_ids",
};

/**
 * The backend's 422 VALIDATION_ERROR message is the Zod issues joined as
 * "path: message; path: message" (helpers/request-validation.ts). When every
 * issue names a form field (an array index like award_body_ids.0 counts as
 * its field), they become per-field errors; otherwise null, and the caller
 * shows the whole message in the banner. Same parsing as Academic Years.
 */
function fieldErrorsFrom(message: string | null): Array<{ field: string; message: string }> | null {
  if (!message) return null;
  const errors: Array<{ field: string; message: string }> = [];
  for (const part of message.split("; ")) {
    const match = /^([a-z_]+)(?:\.\d+)?: (.+)$/.exec(part.trim());
    const field = match ? (FIELD_ALIASES[match[1]] ?? match[1]) : null;
    if (!match || !field || !FORM_FIELDS.has(field)) return null;
    errors.push({ field, message: match[2] });
  }
  return errors.length > 0 ? errors : null;
}

const RESULT_TEMPLATE_CODES = new Set(["RESULT_TEMPLATE_REQUIRED", "RESULT_TEMPLATE_NOT_AVAILABLE", "RESULT_TEMPLATE_NOT_FOUND"]);

/**
 * ERP error body { success:false, error:{ code, message } } -> CrudResult.
 * `input` (create/update only) lets STAFF_NOT_FOUND land on the signatory
 * field whose id the backend's message names.
 */
function toResult<T>(response: Response, body: unknown, input?: SchoolTypeWireInput): CrudResult<T> {
  const { code, message } = extractErpError(body);
  const text = message ?? undefined;
  const onField = (...fields: string[]): CrudResult<T> => ({
    ok: false,
    kind: "validation",
    errors: fields.map((field) => ({ field, message: text, code: code ?? undefined })),
  });

  if (code === "DUPLICATE_NAME") return onField("name");
  if (code === "AWARD_BODY_REQUIRED" || code === "AWARD_BODY_NOT_FOUND") return onField("award_body_ids");
  if (code && RESULT_TEMPLATE_CODES.has(code)) return onField("result_template_id");
  if (code === "SCHOOL_TYPE_SIGNER_XOR") return onField("head_teacher_staff_id", "principal_staff_id");
  if (code === "ID_CARD_TEMPLATE_KIND_MISMATCH" && message) {
    const kind = /as the (student|staff) template/.exec(message)?.[1];
    if (kind) return onField(`${kind}_id_card_template_id`);
  }
  if ((code === "ID_CARD_TEMPLATE_NOT_FOUND" || code === "ID_CARD_TEMPLATE_INACTIVE") && input) {
    // The message doesn't say which card; attributable only when exactly one was set.
    const setCards = (["student_id_card_template_id", "staff_id_card_template_id"] as const).filter((field) => !!input[field]);
    if (setCards.length === 1) return onField(setCards[0]);
  }
  if (code === "STAFF_NOT_FOUND" && message && input) {
    const fields = (["head_teacher_staff_id", "principal_staff_id"] as const).filter((field) => {
      const id = input[field];
      return !!id && message.includes(id);
    });
    if (fields.length > 0) return onField(...fields);
  }
  if (code === "SCHOOL_TYPE_HAS_CLASSES" || code === "SCHOOL_TYPE_NOT_FOUND") {
    return { ok: false, kind: "conflict", message: text };
  }
  if (code === "FORBIDDEN" || code === "UNAUTHORIZED" || response.status === 403) {
    return { ok: false, kind: "forbidden", message: text };
  }
  if (code === "VALIDATION_ERROR" || response.status === 422) {
    const fieldErrors = fieldErrorsFrom(message);
    if (fieldErrors) return { ok: false, kind: "validation", errors: fieldErrors };
    // Not attributable to a field (both ID cards set, unparseable message):
    // the banner shows the backend's own text. Keeps the 4xx status so it's never retried.
    return { ok: false, kind: "server", message: text, status: response.status };
  }
  if (response.status === 409) return { ok: false, kind: "conflict", message: text };
  // 401 isn't handled here: apiFetch already retries once via /auth/refresh
  // and force-logs-out + redirects to /login on failure, same as every
  // other authenticated call in this app. 404s (STAFF_NOT_FOUND without a
  // matching id, ID_CARD_TEMPLATE_NOT_FOUND with both cards set) reach the banner with their text.
  return { ok: false, kind: "server", message: text, status: response.status };
}

function extractSchoolTypeList(body: unknown): SchoolTypeBase[] {
  const items = (body as { data?: { items?: unknown } } | null)?.data?.items;
  return Array.isArray(items) ? (items as SchoolTypeBase[]) : [];
}

async function realList(): Promise<CrudResult<SchoolTypeBase[]>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${BASE_PATH}?page=1&limit=200`, { method: "GET" });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (response.ok) {
    return { ok: true, data: extractSchoolTypeList(body) };
  }
  return toResult(response, body);
}

async function realCreate(data: SchoolTypeWireInput): Promise<CrudResult<SchoolTypeBase>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(BASE_PATH, { method: "POST", body: JSON.stringify(data) });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (response.ok) {
    const created = (body as { data?: SchoolTypeBase } | null)?.data;
    if (created) return { ok: true, data: created };
    return { ok: false, kind: "server" };
  }
  return toResult(response, body, data);
}

async function realUpdate(id: string, data: SchoolTypeWireInput): Promise<CrudResult<SchoolTypeBase>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${BASE_PATH}/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (response.ok) {
    const updated = (body as { data?: SchoolTypeBase } | null)?.data;
    if (updated) return { ok: true, data: updated };
    return { ok: false, kind: "server" };
  }
  return toResult(response, body, data);
}

async function realRemove(id: string): Promise<CrudResult<void>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${BASE_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    return { ok: false, kind: "network" };
  }

  if (response.ok) return { ok: true, data: undefined };
  const body = await parseBody(response);
  return toResult(response, body);
}

// ---------------------------------------------------------------------------
// Public surface: real (or dev-bypass mock) School Type + assignments.
// ---------------------------------------------------------------------------

/**
 * The real POST/PUT body: the base fields + the nine backend-accepted
 * assignment fields. report_logo_file_id is never sent (pending backend).
 * PUT leaves out an empty result_template_id — the backend rejects null on
 * update; POST always sends it (empty -> the backend's required error).
 */
function toWireInput(data: SchoolTypeInput, mode: "create" | "update"): SchoolTypeWireInput {
  const { report_logo_file_id: _pendingBackend, result_template_id, ...rest } = data;
  void _pendingBackend;
  if (mode === "update" && !result_template_id) return rest;
  return { ...rest, result_template_id };
}

function assignmentsOf(data: SchoolTypeInput): SchoolTypeAssignments {
  return {
    result_template_id: data.result_template_id,
    student_id_card_template_id: data.student_id_card_template_id,
    staff_id_card_template_id: data.staff_id_card_template_id,
    report_logo_file_id: data.report_logo_file_id,
    report_display_name: data.report_display_name,
    motto: data.motto,
    mission_statement: data.mission_statement,
    auto_fill_attainment_default: data.auto_fill_attainment_default,
    head_teacher_staff_id: data.head_teacher_staff_id,
    principal_staff_id: data.principal_staff_id,
  };
}

/** Whether the real backend is behind this call (the dev bypass keeps every assignment field in the mock side-store). */
const assignmentsFromBackend = SCHOOL_TYPE_ASSIGNMENTS_LIVE && !DEV_AUTH_BYPASS;

/**
 * Real tenants: the fields come back on the entity itself; the report logo
 * (pending backend) is merged from this browser's pending-logo store.
 * Dev bypass: everything is merged from the mock side-store.
 */
function withAssignments(row: SchoolTypeBase): SchoolType {
  if (!assignmentsFromBackend) return { ...row, ...loadMockAssignments(row.id) };
  const assignments = assignmentsFromWire(row as unknown as Record<string, unknown>);
  if (!REPORT_LOGO_LIVE) assignments.report_logo_file_id = loadPendingReportLogo(row.id);
  return { ...row, ...assignments };
}

/** The save succeeded: keep whatever still lives in this browser (all fields under the bypass, else the pending logo). */
function afterSave(result: CrudResult<SchoolTypeBase>, data: SchoolTypeInput): CrudResult<SchoolType> {
  if (!result.ok) return result;
  if (!assignmentsFromBackend) saveMockAssignments(result.data.id, assignmentsOf(data));
  else if (!REPORT_LOGO_LIVE) savePendingReportLogo(result.data.id, data.report_logo_file_id);
  return { ok: true, data: withAssignments(result.data) };
}

async function list(): Promise<CrudResult<SchoolType[]>> {
  const result = DEV_AUTH_BYPASS ? await devList() : await realList();
  return result.ok ? { ok: true, data: result.data.map(withAssignments) } : result;
}

async function create(data: SchoolTypeInput): Promise<CrudResult<SchoolType>> {
  return afterSave(DEV_AUTH_BYPASS ? await devCreate(data) : await realCreate(toWireInput(data, "create")), data);
}

async function update(id: string, data: SchoolTypeInput): Promise<CrudResult<SchoolType>> {
  return afterSave(DEV_AUTH_BYPASS ? await devUpdate(id, data) : await realUpdate(id, toWireInput(data, "update")), data);
}

async function remove(id: string): Promise<CrudResult<void>> {
  const result = DEV_AUTH_BYPASS ? await devRemove(id) : await realRemove(id);
  if (result.ok) {
    if (!assignmentsFromBackend) deleteMockAssignments(id);
    else if (!REPORT_LOGO_LIVE) deletePendingReportLogo(id);
  }
  return result;
}

export const schoolTypesService: CrudService<SchoolType, SchoolTypeInput, SchoolTypeInput> = {
  queryKey: ["setup", "schoolTypes"],
  // A type's auto-fill default feeds every exam read (auto-fill list, entry
  // sheets, results, broadsheets, report cards) — refetch them all.
  relatedQueryKeys: [["exam"]],
  list,
  create,
  update,
  remove,
};
