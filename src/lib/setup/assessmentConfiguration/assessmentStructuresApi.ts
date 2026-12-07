import { DEV_AUTH_BYPASS } from "@/lib/auth/authBridge";
import type { CrudResult, CrudService } from "@/lib/setup/crudTypes";
import { extractErpError } from "@/lib/setup/erpError";
import {
  readEntity,
  readListItems,
  realTransport,
  sendCatalogRequest,
  str,
  toCatalogResult,
  type HttpMethod,
} from "@/lib/setup/assessmentConfiguration/templateCatalog";
import { assessmentStructuresMockTransport } from "@/lib/setup/assessmentConfiguration/mock/assessmentStructuresMock";
import { nestedStructureFromWire } from "@/lib/setup/assessmentConfiguration/assessmentStructureWire";
import {
  ASSESSMENT_MODES,
  BREAKDOWN_MODES,
  COMPONENT_CATEGORIES,
  normalizeStructureInput,
  round2,
  WEIGHTED_SUBFIELD_TOTAL,
  type AssessmentComponent,
  type AssessmentStructure,
  type AssessmentStructureInput,
  type AssessmentSubfield,
} from "@/lib/setup/assessmentConfiguration/assessmentStructure";

/**
 * Assessment Types (score structures) — erp/assessment-structures.
 *
 * LIVE / MOCK: ASSESSMENT_STRUCTURES_LIVE below is this domain's own flag
 * (same pattern as EXAM_LIVE in examApi.ts — kept here because the exam
 * mock imports this file, so importing examApi would be a cycle). Live on
 * a tenant; under DEV_AUTH_BYPASS always the mock, whatever the flag.
 *
 * TWO SERVICES, on purpose:
 *   - assessmentStructuresService — follows the flag. The Assessment Types
 *     screen and the Class Terms structure picker use it.
 *   - assessmentStructuresMockService — ALWAYS the mock transport. The
 *     still-mock exam domains (examMockBackend, examListMock,
 *     examMockStore, Grade Book, Report Progression student entry, mock
 *     marks) and setupProgress read it, so real structure ids never reach
 *     a mock exam screen (the mock exams name the mock seeds' ids). Its
 *     query key sits under assessmentStructuresQueryKey, so a write on the
 *     Assessment Types screen still invalidates it.
 *
 * LIVE contract (backend src/modules/assessment-structures, read via gh at
 * 7e1ec0a). Envelope { success, data }; list { items, total, page, limit,
 * has_more }, default first then name.
 *   GET    erp/assessment-structures?page=&limit=   (school_admin + teacher)
 *   POST   erp/assessment-structures                (school_admin only)
 *   PUT    erp/assessment-structures/:id            PARTIAL body (school_admin only);
 *          `components`, when sent, replaces the tree (children matched by
 *          id, else by name, so ids survive)
 *   DELETE erp/assessment-structures/:id            soft delete (school_admin only)
 *   There is NO set-default route: PUT { is_default: true } (clears the
 *   old default). is_default: false on the current default is a 422 —
 *   so an update never sends is_default: false.
 *
 *   Row: { id, name, mode component_based|grade_based, is_default,
 *     is_active, is_grade_book, grading_scale_id, grading_scale {id,name},
 *     rating_scale_id|null, rating_scale, components (flat CA1..EXAM
 *     projection — IGNORED), nested_components (the real tree, read by
 *     nestedStructureFromWire) }
 *   Write: { name, mode, is_default, is_active, is_grade_book,
 *     grading_scale_id (REQUIRED on create), rating_scale_id? (optional,
 *     never sent here), components: [{ id?, name, category ca|exam,
 *     max_score, weight, display_order, breakdown none|sum|weighted,
 *     subfields: [{ id?, name, max_score, weight, display_order }] }] }
 *
 *   Remap from the app model (toLiveBody):
 *     - max -> max_score.
 *     - weight is REQUIRED > 0 (≤ 100) on every component and sub-field.
 *       A component's null weight ("contributes its max") is sent as
 *       weight = max, so the 100 total is unchanged; on read a weight equal
 *       to its max comes back as null, so the builder shows it unchanged.
 *     - A "sum" sub-field has no weight of its own in the model; the
 *       backend still requires one (not checked against 100), so it gets
 *       its share of the component's max as a % (always in (0, 100]).
 *   Backend rules (mirrored by validateStructure before any send):
 *     component_based ≥ 1 component, ≤ 20; component weights total EXACTLY
 *     100; unique component names (and sub-field names per component);
 *     sum -> sub-field maxes total the component max; weighted -> sub-field
 *     weights total 100; none -> no sub-fields. grade_based has none.
 *
 *   Errors (ERP envelope { success:false, error:{ code, message } }):
 *     404 ASSESSMENT_STRUCTURE_NOT_FOUND
 *     409 DUPLICATE_NAME                    structure name (also a duplicate component / sub-field name)
 *     409 ASSESSMENT_STRUCTURE_ALREADY_EXISTS
 *     409 ASSESSMENT_STRUCTURE_LOCKED       marks exist for an exam using it (no edit / delete)
 *     409 ASSESSMENT_STRUCTURE_IN_USE       assigned to a class term / template (no delete,
 *                                           deactivate or mode change)
 *     409 ASSESSMENT_COMPONENT_IN_USE       a removed component still has an exam
 *     422 VALIDATION_ERROR                  message names the rule
 *     403                                   a teacher writing (school_admin only)
 *   All surface the backend's message, except 403 (a clean "no
 *   permission" message from the screen).
 *
 * MOCK — the earlier PROPOSED shape (assessmentStructuresMock.ts): flat
 * `components` with `max` and nullable `weight`, POST .../set-default.
 * Unchanged; read and written by fromWire / toWire below (gradeBookApi's
 * mock reads fromWire too).
 */
export const ASSESSMENT_STRUCTURES_LIVE = true;

/** Whether the flag-following service talks to the mock (dev bypass, or the flag off). */
export const assessmentStructuresUseMock = DEV_AUTH_BYPASS || !ASSESSMENT_STRUCTURES_LIVE;

const liveChannel = { transport: realTransport, isMock: false };
const mockChannel = { transport: assessmentStructuresMockTransport, isMock: true };
const channel = assessmentStructuresUseMock ? mockChannel : liveChannel;

export const assessmentStructuresQueryKey = ["setup", "assessmentStructures"] as const;

const BASE_PATH = "erp/assessment-structures";

function structurePath(id: string, action?: string): string {
  return `${BASE_PATH}/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;
}

/** Fetched once at limit=200 and handled client-side — a school has a handful of structures. */
const LIST_PATH = `${BASE_PATH}?page=1&limit=200`;

// ---------------------------------------------------------------------------
// Wire mapping (tolerant reads)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function byDisplayOrder<T extends { display_order: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.display_order - b.display_order);
}

function subfieldFromWire(value: unknown): AssessmentSubfield {
  const r = asRecord(value);
  return {
    id: str(r.id),
    name: str(r.name),
    max: numberOr(r.max, 0),
    weight: numberOrNull(r.weight),
    display_order: numberOr(r.display_order, 0),
  };
}

function componentFromWire(value: unknown): AssessmentComponent {
  const r = asRecord(value);
  return {
    id: str(r.id),
    name: str(r.name),
    category: oneOf(COMPONENT_CATEGORIES, r.category, "ca"),
    max: numberOr(r.max, 0),
    weight: numberOrNull(r.weight),
    display_order: numberOr(r.display_order, 0),
    breakdown: oneOf(BREAKDOWN_MODES, r.breakdown, "none"),
    subfields: byDisplayOrder(asList(r.subfields).map(subfieldFromWire)),
  };
}

/** MOCK shape (the earlier proposed contract) -> app model. */
export function fromWire(value: unknown): AssessmentStructure {
  const r = asRecord(value);
  return {
    id: str(r.id),
    name: str(r.name),
    mode: oneOf(ASSESSMENT_MODES, r.mode, "component_based"),
    is_default: r.is_default === true,
    is_active: r.is_active !== false,
    is_grade_book: r.is_grade_book === true,
    grading_scale_id: str(r.grading_scale_id) || null,
    components: byDisplayOrder(asList(r.components).map(componentFromWire)),
  };
}

/** App model -> MOCK write body. */
export function toWire(input: AssessmentStructureInput): AssessmentStructureInput {
  return normalizeStructureInput(input);
}

// ---------------------------------------------------------------------------
// LIVE mapping (deployed contract — see the header)
// ---------------------------------------------------------------------------

/** A stored weight equal to its max means "contributes its max" — the model's null. */
function weightOrNull(weight: number | null, max: number): number | null {
  return weight !== null && round2(weight) === round2(max) ? null : weight;
}

/** Deployed row -> app model: the nested tree, with weight = max read back as null. */
export function liveFromWire(value: unknown): AssessmentStructure {
  const structure = nestedStructureFromWire(value);
  return {
    ...structure,
    components: structure.components.map((component) => ({
      ...component,
      weight: weightOrNull(component.weight, component.max),
      // A "sum" sub-field's weight is a backend-only filler (see sumSubfieldWeight); the model has none.
      subfields: component.subfields.map((sub) => ({
        ...sub,
        weight: component.breakdown === "weighted" ? sub.weight : null,
      })),
    })),
  };
}

/** A "sum" sub-field's required weight: its share of the component max, as a %, kept in (0, 100]. */
function sumSubfieldWeight(subMax: number, componentMax: number): number {
  if (!(componentMax > 0)) return WEIGHTED_SUBFIELD_TOTAL;
  return Math.min(WEIGHTED_SUBFIELD_TOTAL, Math.max(0.01, round2((subMax / componentMax) * WEIGHTED_SUBFIELD_TOTAL)));
}

type LiveSubfieldBody = { id?: string; name: string; max_score: number; weight: number; display_order: number };
type LiveComponentBody = {
  id?: string;
  name: string;
  category: AssessmentComponent["category"];
  max_score: number;
  weight: number;
  display_order: number;
  breakdown: AssessmentComponent["breakdown"];
  subfields: LiveSubfieldBody[];
};

/** App model -> deployed write body. `mode` "update" leaves out what a partial PUT must not send. */
export function toLiveBody(input: AssessmentStructureInput, mode: "create" | "update"): Record<string, unknown> {
  const normalized = normalizeStructureInput(input);
  const components: LiveComponentBody[] = normalized.components.map((component) => ({
    ...(component.id ? { id: component.id } : {}),
    name: component.name,
    category: component.category,
    max_score: component.max,
    weight: component.weight ?? component.max,
    display_order: component.display_order,
    breakdown: component.breakdown,
    subfields: component.subfields.map((sub) => ({
      ...(sub.id ? { id: sub.id } : {}),
      name: sub.name,
      max_score: sub.max,
      weight: component.breakdown === "weighted" && sub.weight !== null ? sub.weight : sumSubfieldWeight(sub.max, component.max),
      display_order: sub.display_order,
    })),
  }));
  return {
    name: normalized.name,
    mode: normalized.mode,
    // The default is only ever MOVED (PUT is_default: true on another); false on the current default is a 422.
    ...(mode === "create" || normalized.is_default ? { is_default: normalized.is_default } : {}),
    is_active: normalized.is_active,
    is_grade_book: normalized.is_grade_book,
    // Required on create (validated in the form first); an update without one keeps the stored scale.
    ...(normalized.grading_scale_id ? { grading_scale_id: normalized.grading_scale_id } : {}),
    components,
  };
}

/** Codes whose backend message explains a state conflict well enough to show as-is. */
const LIVE_CONFLICT_CODES = new Set([
  "ASSESSMENT_STRUCTURE_NOT_FOUND",
  "ASSESSMENT_STRUCTURE_ALREADY_EXISTS",
  "ASSESSMENT_STRUCTURE_LOCKED",
  "ASSESSMENT_STRUCTURE_IN_USE",
  "ASSESSMENT_COMPONENT_IN_USE",
  "GRADE_SCALE_LOCKED",
]);

/** Deployed error body -> CrudResult (see the header's error list). */
export function liveErrorResult<T>(status: number, body: unknown): CrudResult<T> {
  const { code, message } = extractErpError(body);
  const text = message ?? undefined;
  // A write by a teacher: the screen's own clean message, not the middleware's wording.
  if (status === 403) return { ok: false, kind: "forbidden" };
  if (code === "DUPLICATE_NAME") {
    // The same code covers a duplicate component / sub-field name ("Component "X" is used more than once").
    if (message && /^(Component|Subfield)/.test(message)) return { ok: false, kind: "server", message: text, status };
    return { ok: false, kind: "validation", errors: [{ field: "name", message: text, code }] };
  }
  if (code && LIVE_CONFLICT_CODES.has(code)) return { ok: false, kind: "conflict", message: text, code };
  return toCatalogResult<T>(status, body);
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

type Channel = typeof liveChannel;

async function sendLive<T>(method: HttpMethod, path: string, payload: unknown, onSuccess: (body: unknown) => CrudResult<T>): Promise<CrudResult<T>> {
  if (DEV_AUTH_BYPASS) return { ok: false, kind: "devBypassUnavailable" };
  let response;
  try {
    response = await realTransport(method, path, payload);
  } catch {
    return { ok: false, kind: "network" };
  }
  if (response.status >= 200 && response.status < 300) return onSuccess(response.body);
  return liveErrorResult<T>(response.status, response.body);
}

function entityResult(read: (value: unknown) => AssessmentStructure): (body: unknown) => CrudResult<AssessmentStructure> {
  return (body) => {
    const entity = readEntity(body);
    return entity ? { ok: true, data: read(entity) } : { ok: false, kind: "server" };
  };
}

function listFrom(chosen: Channel): () => Promise<CrudResult<AssessmentStructure[]>> {
  if (chosen.isMock) {
    return () => sendCatalogRequest(chosen, "GET", LIST_PATH, undefined, (body) => ({ ok: true, data: readListItems(body).map(fromWire) }));
  }
  return () => sendLive("GET", LIST_PATH, undefined, (body) => ({ ok: true, data: readListItems(body).map(liveFromWire) }));
}

const list = listFrom(channel);

async function create(input: AssessmentStructureInput): Promise<CrudResult<AssessmentStructure>> {
  if (channel.isMock) return sendCatalogRequest(channel, "POST", BASE_PATH, toWire(input), entityResult(fromWire));
  return sendLive("POST", BASE_PATH, toLiveBody(input, "create"), entityResult(liveFromWire));
}

async function update(id: string, input: AssessmentStructureInput): Promise<CrudResult<AssessmentStructure>> {
  if (channel.isMock) return sendCatalogRequest(channel, "PUT", structurePath(id), toWire(input), entityResult(fromWire));
  return sendLive("PUT", structurePath(id), toLiveBody(input, "update"), entityResult(liveFromWire));
}

async function remove(id: string): Promise<CrudResult<void>> {
  const done = () => ({ ok: true as const, data: undefined });
  if (channel.isMock) return sendCatalogRequest(channel, "DELETE", structurePath(id), undefined, done);
  return sendLive("DELETE", structurePath(id), undefined, done);
}

/** Live: a partial PUT { is_default: true } (no set-default route). Mock: its own set-default route. */
async function setDefault(id: string): Promise<CrudResult<AssessmentStructure>> {
  if (channel.isMock) return sendCatalogRequest(channel, "POST", structurePath(id, "set-default"), undefined, entityResult(fromWire));
  return sendLive("PUT", structurePath(id), { is_default: true }, entityResult(liveFromWire));
}

export const assessmentStructuresService: CrudService<
  AssessmentStructure,
  AssessmentStructureInput,
  AssessmentStructureInput
> = {
  queryKey: assessmentStructuresQueryKey,
  list,
  create,
  update,
  remove,
  customActions: { setDefault },
};

/**
 * Read-only, ALWAYS the mock — for the still-mock exam domains and
 * setupProgress (see the header). Its key is a child of
 * assessmentStructuresQueryKey, so Assessment Types writes invalidate it.
 */
export const assessmentStructuresMockService = {
  queryKey: [...assessmentStructuresQueryKey, "mock"] as const,
  list: listFrom(mockChannel),
};
