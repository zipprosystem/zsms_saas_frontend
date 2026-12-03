import { DEV_AUTH_BYPASS } from "@/lib/auth/authBridge";
import type { CrudResult, CrudService } from "@/lib/setup/crudTypes";
import {
  createMockCatalog,
  readEntity,
  readListItems,
  realTransport,
  sendCatalogRequest,
  str,
  strOrNull,
  templateStatusFromWire,
  type MockTemplateRow,
  type TemplateStatus,
} from "@/lib/setup/assessmentConfiguration/templateCatalog";

/**
 * ID Card Templates catalog — LIVE on erp/id-card-templates (backend
 * src/modules/id-card-templates; platform-authored, seeded by migration
 * 030). Under DEV_AUTH_BYPASS there is no backend, so the localStorage
 * mock below stands in.
 *
 *   GET    erp/id-card-templates?kind=student|staff&page=&limit=&include_inactive=true
 *                                          -> { items, total, page, limit, has_more }
 *                                          (archived hidden unless include_inactive)
 *   GET    erp/id-card-templates/:id       (unused here)
 *   DELETE erp/id-card-templates/:id       archives (is_active -> false)
 *   There is NO create / update route: the catalog screen's create / edit /
 *   set-default actions get a 404 (surfaced as a conflict). The school-wide
 *   default ID card lives in General Settings, not on the template.
 *
 * Backend entity: { id, key, name, kind, is_active, created_at,
 * updated_at }. fromWire maps it onto the app shape below: is_active ->
 * status (available / archived); is_default false; description and
 * suited_for_label null; preview_path derived from the seeded key (both
 * seeds preview from the same design file, which shows the student or
 * staff card by `kind`).
 */
const USE_MOCK = DEV_AUTH_BYPASS;

export type IdCardKind = "student" | "staff";

export const ID_CARD_KINDS: readonly IdCardKind[] = ["student", "staff"];

export type IdCardTemplate = {
  id: string;
  name: string;
  description: string | null;
  suited_for_label: string | null;
  kind: IdCardKind;
  status: TemplateStatus;
  is_default: boolean;
  preview_path: string | null;
};

export type IdCardTemplateInput = {
  name: string;
  description: string | null;
  suited_for_label: string | null;
  kind: IdCardKind;
  status: TemplateStatus;
  is_default: boolean;
};

type IdCardTemplateWriteBody = IdCardTemplateInput;

export function idCardTemplatesQueryKey(kind: IdCardKind): readonly unknown[] {
  return ["setup", "idCardTemplates", kind];
}

const BASE_PATH = "erp/id-card-templates";
const WRITABLE_FIELDS = ["name", "description", "suited_for_label", "kind", "status", "is_default"] as const;

/** The static preview for each seeded ID card (public/template-previews), by backend key. */
const PREVIEW_PATH_BY_KEY: Record<string, string> = {
  default_student_id_card: "/template-previews/id-card-templates.html",
  default_staff_id_card: "/template-previews/id-card-templates.html",
};

/** Backend sends is_active; the mock sends status. */
function statusFromWire(r: Record<string, unknown>): TemplateStatus {
  if (typeof r.status === "string") return templateStatusFromWire(r.status);
  return r.is_active === false ? "archived" : "available";
}

export function fromWire(value: unknown): IdCardTemplate {
  const r = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const key = strOrNull(r.key);
  return {
    id: str(r.id),
    name: str(r.name),
    description: strOrNull(r.description),
    suited_for_label: strOrNull(r.suited_for_label),
    kind: r.kind === "staff" ? "staff" : "student",
    status: statusFromWire(r),
    is_default: r.is_default === true,
    preview_path: strOrNull(r.preview_path) ?? (key ? (PREVIEW_PATH_BY_KEY[key] ?? null) : null),
  };
}

export function toWire(input: IdCardTemplateInput): IdCardTemplateWriteBody {
  return {
    name: input.name,
    description: input.description,
    suited_for_label: input.suited_for_label,
    kind: input.kind,
    status: input.status,
    is_default: input.is_default,
  };
}

function toInput(template: IdCardTemplate): IdCardTemplateInput {
  return {
    name: template.name,
    description: template.description,
    suited_for_label: template.suited_for_label,
    kind: template.kind,
    status: template.status,
    is_default: template.is_default,
  };
}

const SEEDS: Array<IdCardTemplate & MockTemplateRow> = [
  {
    id: "3b8e6a2d-5c4f-4e1a-8b7d-000000000001",
    name: "Default Student ID Card",
    description: "Landscape CR80 card: crest, photo, name, level and date of birth, with a QR code on the back.",
    suited_for_label: "All students",
    kind: "student",
    status: "available",
    is_default: true,
    preview_path: "/template-previews/id-card-templates.html",
  },
  {
    id: "3b8e6a2d-5c4f-4e1a-8b7d-000000000002",
    name: "Default Staff ID Card",
    description: "Portrait CR80 card: crest, photo, name, role and staff ID, with a QR code on the back.",
    suited_for_label: "All staff",
    kind: "staff",
    status: "available",
    is_default: true,
    preview_path: "/template-previews/id-card-templates.html",
  },
];

const transport = USE_MOCK
  ? createMockCatalog({
      basePath: BASE_PATH,
      storageKey: "zsms.mockIdCardTemplates",
      seeds: SEEDS,
      // One default per kind (BACKEND-OWNED rule).
      defaultScope: (row) => str(row.kind),
      matchesQuery: (row, query) => !query.get("kind") || row.kind === query.get("kind"),
      writableFields: WRITABLE_FIELDS,
    })
  : realTransport;

const channel = { transport, isMock: USE_MOCK };

function entityResult(body: unknown): CrudResult<IdCardTemplate> {
  const entity = readEntity(body);
  return entity ? { ok: true, data: fromWire(entity) } : { ok: false, kind: "server" };
}

function templatePath(id: string): string {
  return `${BASE_PATH}/${encodeURIComponent(id)}`;
}

/**
 * One service per kind — the list is always fetched with ?kind=, so each
 * kind has its own cache entry (the Student/Staff tabs and the School
 * Type form's two dropdowns share them).
 */
function createIdCardTemplatesService(
  kind: IdCardKind,
): CrudService<IdCardTemplate, IdCardTemplateInput, IdCardTemplateInput> & {
  setDefault: (template: IdCardTemplate) => Promise<CrudResult<IdCardTemplate>>;
  capabilities: { create: boolean; setDefault: boolean };
} {
  const update = (id: string, input: IdCardTemplateInput) =>
    sendCatalogRequest(channel, "PUT", templatePath(id), toWire(input), entityResult);

  return {
    queryKey: idCardTemplatesQueryKey(kind),
    // The backend has no create/update route (platform-authored catalog; the school default is a
    // General Settings choice), so on tenants only preview + archive are offered. The dev-bypass mock supports all.
    capabilities: { create: USE_MOCK, setDefault: USE_MOCK },
    list: () =>
      sendCatalogRequest(channel, "GET", `${BASE_PATH}?kind=${kind}&page=1&limit=200&include_inactive=true`, undefined, (body) => ({
        ok: true,
        data: readListItems(body).map(fromWire),
      })),
    create: (input) => sendCatalogRequest(channel, "POST", BASE_PATH, toWire({ ...input, kind }), entityResult),
    update,
    /** Archive — the catalog never hard-deletes. */
    remove: (id) => sendCatalogRequest(channel, "DELETE", templatePath(id), undefined, () => ({ ok: true, data: undefined })),
    /** Default for its kind: a full PUT with is_default: true (the backend clears that kind's previous default). */
    setDefault: (template) => update(template.id, { ...toInput(template), is_default: true }),
  };
}

/** Module-level singletons, one per kind. */
export const idCardTemplatesServices: Record<IdCardKind, ReturnType<typeof createIdCardTemplatesService>> = {
  student: createIdCardTemplatesService("student"),
  staff: createIdCardTemplatesService("staff"),
};
