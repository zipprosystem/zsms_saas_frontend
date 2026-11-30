import { apiFetch } from "@/lib/api/client";
import { DEV_AUTH_BYPASS } from "@/lib/auth/authBridge";
import type { CrudResult, CrudService } from "@/lib/setup/crudTypes";
import { extractErpError } from "@/lib/setup/erpError";

/**
 * Confirmed contract: { success, data }, Bearer auth via apiFetch. A new
 * academic year is always created inactive; only POST .../activate flips
 * is_active (and implicitly flips whichever other year was active to
 * false, server-side — this frontend never tries to reason about that
 * itself, it just refetches the list after any mutation).
 *
 * GET's list shape, confirmed against a deployed tenant 2026-09-24:
 *   { success: true, data: { items: [...], total, page, limit, has_more } }
 * — i.e. paginated, not a bare array (the original, wrong assumption).
 * create/update/activate all confirmed to return { success, data: <entity> }
 * directly (the entity itself, never wrapped in `items`) — no change needed
 * there, only the list parse was wrong.
 *
 * The endpoint DOES support server-side pagination (page/limit/total/
 * has_more) — this screen still paginates the returned items client-side
 * (fine here; a school won't have >50 academic years). Muntajir says
 * Classes/Sections/Subjects share this exact {data:{items,total,page,
 * limit,has_more}} shape, so for a future high-volume screen,
 * CrudService.list() (currently a no-args () => Promise<CrudResult<T[]>>)
 * and useCrudTable would need extending to accept and forward page/limit
 * and read total/has_more back, rather than fetching everything at once.
 */

/**
 * Day = every student is a day student; Boarding = every student boards;
 * Both = mixed (per-student mode applies). Drives whether the Students
 * wizard/list even offer a Boarding House field/column for this year.
 */
export type SchoolMode = "day" | "boarding" | "both";

export type AcademicYear = {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
  is_active: boolean;
  /** null = the backend sent a missing/unrecognised value — never guessed (see schoolModeFromWire). */
  school_mode: SchoolMode | null;
};

export type AcademicYearInput = {
  name: string;
  start_date: string;
  end_date: string;
  school_mode: SchoolMode;
};

const BASE_PATH = "erp/academic-years";

async function parseBody(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

/** The form's field keys — a backend VALIDATION_ERROR path naming one of these is shown on that field. */
const FORM_FIELDS = new Set(["name", "start_date", "end_date", "school_mode"]);

/**
 * The backend's 422 VALIDATION_ERROR message is the Zod issues joined as
 * "path: message; path: message" (helpers/request-validation.ts). When every
 * issue names a form field, they become per-field errors (shown under the
 * field); otherwise null, and the caller shows the whole message in the banner.
 */
function fieldErrorsFrom(message: string | null): Array<{ field: string; message: string }> | null {
  if (!message) return null;
  const errors: Array<{ field: string; message: string }> = [];
  for (const part of message.split("; ")) {
    const match = /^([a-z_]+): (.+)$/.exec(part.trim());
    if (!match || !FORM_FIELDS.has(match[1])) return null;
    errors.push({ field: match[1], message: match[2] });
  }
  return errors.length > 0 ? errors : null;
}

/**
 * ERP error body { success:false, error:{ code, message } } -> CrudResult.
 * Codes from the backend's academics.service.ts / request-validation.ts.
 */
function toResult<T>(response: Response, body: unknown): CrudResult<T> {
  const { code, message } = extractErpError(body);
  const text = message ?? undefined;

  if (code === "DUPLICATE_NAME") {
    return { ok: false, kind: "validation", errors: [{ field: "name", message: text, code }] };
  }
  if (code === "VALIDATION_ERROR" || response.status === 422) {
    const fieldErrors = fieldErrorsFrom(message);
    if (fieldErrors) return { ok: false, kind: "validation", errors: fieldErrors };
    // Not attributable to a field: the banner shows the backend's own text. Keeps the 4xx status so it's never retried.
    return { ok: false, kind: "server", message: text, status: response.status };
  }
  // ACTIVE_YEAR_DELETE (409), ACADEMIC_YEAR_NOT_FOUND (404), any other conflict — the backend's message reaches the banner.
  if (code === "ACTIVE_YEAR_DELETE" || code === "ACADEMIC_YEAR_NOT_FOUND" || response.status === 404 || response.status === 409) {
    return { ok: false, kind: "conflict", message: text };
  }
  if (code === "FORBIDDEN" || response.status === 403) return { ok: false, kind: "forbidden", message: text };
  // 401 isn't handled here: apiFetch already retries once via /auth/refresh
  // and force-logs-out + redirects to /login on failure, same as every
  // other authenticated call in this app.
  return { ok: false, kind: "server", message: text, status: response.status };
}

/**
 * school_mode on the wire is "Day" | "Boarding" | "Both" — the backend
 * stores and accepts exactly these and rejects lowercase (422). The app
 * keeps lowercase internally; the mapping happens only here, both ways.
 */
const SCHOOL_MODE_TO_WIRE: Record<SchoolMode, "Day" | "Boarding" | "Both"> = {
  day: "Day",
  boarding: "Boarding",
  both: "Both",
};

/**
 * Wire -> app. Also accepts the lowercase form (tolerant reader). A missing
 * or unrecognised value becomes null — NOT "both": the edit form then asks
 * for a mode instead of silently saving a guessed one.
 */
function schoolModeFromWire(value: unknown): SchoolMode | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  return lower === "day" || lower === "boarding" || lower === "both" ? lower : null;
}

function normalizeAcademicYear(raw: AcademicYear): AcademicYear {
  return { ...raw, school_mode: schoolModeFromWire((raw as { school_mode?: unknown }).school_mode) };
}

function toWireInput(data: AcademicYearInput): Omit<AcademicYearInput, "school_mode"> & { school_mode: string } {
  return { ...data, school_mode: SCHOOL_MODE_TO_WIRE[data.school_mode] };
}

// Confirmed shape: data.items. Still falls back to [] rather than crashing
// if items is ever missing/malformed (e.g. an unexpected error body) —
// cheap safety net, not a sign this is still guessed.
function extractYearList(body: unknown): AcademicYear[] {
  const items = (body as { data?: { items?: unknown } } | null)?.data?.items;
  return Array.isArray(items) ? (items as AcademicYear[]).map(normalizeAcademicYear) : [];
}

async function list(): Promise<CrudResult<AcademicYear[]>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(BASE_PATH, { method: "GET" });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (response.ok) {
    return { ok: true, data: extractYearList(body) };
  }
  return toResult(response, body);
}

async function create(data: AcademicYearInput): Promise<CrudResult<AcademicYear>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(BASE_PATH, { method: "POST", body: JSON.stringify(toWireInput(data)) });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (response.ok) {
    const created = (body as { data?: AcademicYear } | null)?.data;
    if (created) return { ok: true, data: normalizeAcademicYear(created) };
    return { ok: false, kind: "server" };
  }
  return toResult(response, body);
}

async function update(id: string, data: AcademicYearInput): Promise<CrudResult<AcademicYear>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${BASE_PATH}/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(toWireInput(data)),
    });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (response.ok) {
    const updated = (body as { data?: AcademicYear } | null)?.data;
    if (updated) return { ok: true, data: normalizeAcademicYear(updated) };
    return { ok: false, kind: "server" };
  }
  return toResult(response, body);
}

async function remove(id: string): Promise<CrudResult<void>> {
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

async function activate(id: string): Promise<CrudResult<AcademicYear>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };

  let response: Response;
  try {
    response = await apiFetch(`${BASE_PATH}/${encodeURIComponent(id)}/activate`, { method: "POST" });
  } catch {
    return { ok: false, kind: "network" };
  }

  const body = await parseBody(response);
  if (response.ok) {
    const activated = (body as { data?: AcademicYear } | null)?.data;
    if (activated) return { ok: true, data: normalizeAcademicYear(activated) };
    return { ok: false, kind: "server" };
  }
  return toResult(response, body);
}

export const academicYearsService: CrudService<AcademicYear, AcademicYearInput, AcademicYearInput> = {
  queryKey: ["setup", "academicYears"],
  list,
  create,
  update,
  remove,
  customActions: { activate },
};
