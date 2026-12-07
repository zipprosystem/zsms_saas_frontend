import { DEV_AUTH_BYPASS } from "@/lib/auth/authBridge";
import type { AssessmentMode } from "@/lib/setup/assessmentConfiguration/assessmentStructure";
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
 * Result Templates catalog — LIVE on erp/result-templates (backend
 * src/modules/result-templates). Under DEV_AUTH_BYPASS there is no
 * backend, so the localStorage mock below stands in (the exam mock and the
 * dev School Types reference its fixed seed ids).
 *
 *   GET    erp/result-templates?page=&limit=&include_inactive=true
 *                                         -> { items, total, page, limit, has_more }
 *                                         (archived hidden unless include_inactive)
 *   POST   erp/result-templates           body: ResultTemplateWriteBody -> entity
 *   PUT    erp/result-templates/:id       partial body -> entity
 *                                         (is_default: true makes it THE default — the
 *                                         backend clears the previous one)
 *   DELETE erp/result-templates/:id       archives (status -> archived)
 *
 * WIRING SCOPE: the catalog READ (School Type picker, report viewer),
 * archive (DELETE) and set-default (partial PUT { is_default: true }) are
 * reconciled with the backend. Create / edit are NOT (backend create
 * requires layout_definition as a JSON object; PUT rejects null for it) —
 * so on tenants the catalog screen hides Add New (`capabilities`), and
 * create() / update() stay unused until the separate task.
 *
 * Backend entity: { id, key, name, description, suited_for_label,
 * preview_image_file_id, preview_image, status, is_default,
 * assessment_mode, assessment_structure_id } (+ layout_definition, an
 * object, on GET :id). fromWire maps it onto the app shape below:
 * key -> template_key (the stable key of a built-in template:
 * nigerian_terminal, british_progress, modern_generic, nigerian_primary;
 * lela_blossom / white_pearl once seeded; null on a school-created one);
 * preview_path is derived from that key (the static previews in
 * public/template-previews — the backend has none); a layout_definition
 * object is kept as JSON text.
 */
const USE_MOCK = DEV_AUTH_BYPASS;

export type ResultTemplate = {
  id: string;
  template_key: string | null;
  name: string;
  description: string | null;
  suited_for_label: string | null;
  status: TemplateStatus;
  is_default: boolean;
  preview_path: string | null;
  layout_definition: string | null;
  /**
   * The mode of every class whose School Type uses this template — the
   * backend's class-mode rule (exams/class-assessment-mode.ts): the
   * template's assessment_mode, except the fallback modern_generic, and a
   * missing value, which are component_based (General). Read-only.
   */
  assessment_mode: AssessmentMode;
};

export type ResultTemplateInput = {
  name: string;
  description: string | null;
  suited_for_label: string | null;
  status: TemplateStatus;
  is_default: boolean;
  layout_definition: string | null;
};

type ResultTemplateWriteBody = ResultTemplateInput;

export const resultTemplatesQueryKey = ["setup", "resultTemplates"] as const;

const BASE_PATH = "erp/result-templates";
const WRITABLE_FIELDS = ["name", "description", "suited_for_label", "status", "is_default", "layout_definition"] as const;

/** The static preview each built-in template renders with (public/template-previews), by backend key. */
const PREVIEW_PATH_BY_KEY: Record<string, string> = {
  nigerian_terminal: "/template-previews/result-template-nigerian.html",
  british_progress: "/template-previews/result-template-british.html",
  modern_generic: "/template-previews/result-template-modern.html",
  nigerian_primary: "/template-previews/result-template-primary.html",
  lela_blossom: "/template-previews/result-template-lela.html",
  white_pearl: "/template-previews/result-template-whitepearl.html",
};

function layoutFromWire(value: unknown): string | null {
  if (typeof value === "string") return value || null;
  return value && typeof value === "object" ? JSON.stringify(value) : null;
}

export function fromWire(value: unknown): ResultTemplate {
  const r = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  // Backend sends `key`; the mock sends `template_key`.
  const templateKey = strOrNull(r.key) ?? strOrNull(r.template_key);
  return {
    id: str(r.id),
    template_key: templateKey,
    name: str(r.name),
    description: strOrNull(r.description),
    suited_for_label: strOrNull(r.suited_for_label),
    status: templateStatusFromWire(r.status),
    is_default: r.is_default === true,
    // A school-created template (key null) has no static preview.
    preview_path: strOrNull(r.preview_path) ?? (templateKey ? (PREVIEW_PATH_BY_KEY[templateKey] ?? null) : null),
    layout_definition: layoutFromWire(r.layout_definition),
    assessment_mode: templateAssessmentMode(templateKey, r.assessment_mode),
  };
}

/**
 * See ResultTemplate.assessment_mode. A mock row saved before the field
 * existed has none: its British seed is read from the key.
 */
function templateAssessmentMode(templateKey: string | null, value: unknown): AssessmentMode {
  if (templateKey === "modern_generic") return "component_based";
  if (value === "grade_based" || value === "component_based") return value;
  return USE_MOCK && templateKey === "british_progress" ? "grade_based" : "component_based";
}

export function toWire(input: ResultTemplateInput): ResultTemplateWriteBody {
  return {
    name: input.name,
    description: input.description,
    suited_for_label: input.suited_for_label,
    status: input.status,
    is_default: input.is_default,
    layout_definition: input.layout_definition,
  };
}

// Fixed UUIDs so seeded rows keep their ids across reloads (and any
// School Type assignment pointing at them stays valid). One seed per
// backend template_key, each previewing its own file.
const SEEDS: Array<ResultTemplate & MockTemplateRow> = [
  {
    id: "7d2f4c1e-1a0b-4c3d-9e8f-000000000001",
    template_key: "nigerian_terminal",
    name: "Nigerian Terminal Report",
    description: "Continuous assessment and exam scores per subject, with affective and psychomotor ratings.",
    suited_for_label: "Nigerian curriculum — CA + Exam",
    status: "available",
    is_default: true,
    preview_path: "/template-previews/result-template-nigerian.html",
    layout_definition: null,
    assessment_mode: "component_based",
  },
  {
    id: "7d2f4c1e-1a0b-4c3d-9e8f-000000000002",
    template_key: "british_progress",
    name: "British Progress Report",
    description: "Attainment against target grades, with engagement and behaviour levels per subject.",
    suited_for_label: "British / IGCSE 9–1",
    status: "available",
    is_default: false,
    preview_path: "/template-previews/result-template-british.html",
    layout_definition: null,
    assessment_mode: "grade_based",
  },
  {
    id: "7d2f4c1e-1a0b-4c3d-9e8f-000000000003",
    template_key: "modern_generic",
    name: "Modern Generic Report",
    description: "A summary band of headline results above a simple subject table.",
    suited_for_label: "General",
    status: "available",
    is_default: false,
    preview_path: "/template-previews/result-template-modern.html",
    layout_definition: null,
    assessment_mode: "component_based",
  },
  {
    id: "7d2f4c1e-1a0b-4c3d-9e8f-000000000004",
    template_key: "nigerian_primary",
    name: "Primary Terminal Report",
    description: "Primary-school CA and exam scores per subject, with a per-term summary and a cumulative average in the third term.",
    suited_for_label: "Nigerian curriculum — CA + Exam",
    status: "available",
    is_default: false,
    preview_path: "/template-previews/result-template-primary.html",
    layout_definition: null,
    assessment_mode: "component_based",
  },
  {
    id: "7d2f4c1e-1a0b-4c3d-9e8f-000000000005",
    template_key: "lela_blossom",
    name: "LeLa Blossom Report",
    description: "Five-component CA and termly exam report; exam columns grow by term up to first/second-term totals and a cumulative average.",
    suited_for_label: "LeLa Blossom (JSS)",
    status: "available",
    is_default: false,
    preview_path: "/template-previews/result-template-lela.html",
    layout_definition: null,
    assessment_mode: "component_based",
  },
  {
    id: "7d2f4c1e-1a0b-4c3d-9e8f-000000000006",
    template_key: "white_pearl",
    name: "White Pearl Report",
    description: "CA component breakdown, and an exam report with subject units, grade points, total points and GPA.",
    suited_for_label: "White Pearl International (JSS)",
    status: "available",
    is_default: false,
    preview_path: "/template-previews/result-template-whitepearl.html",
    layout_definition: null,
    assessment_mode: "component_based",
  },
];

const transport = USE_MOCK
  ? createMockCatalog({
      basePath: BASE_PATH,
      // .v2: template_key + the three new seeds. Bumped so stored catalogs
      // re-seed (ids are unchanged, so School Type assignments stay valid).
      storageKey: "zsms.mockResultTemplates.v2",
      seeds: SEEDS,
      defaultScope: () => "all",
      writableFields: WRITABLE_FIELDS,
    })
  : realTransport;

const channel = { transport, isMock: USE_MOCK };

function entityResult(body: unknown): CrudResult<ResultTemplate> {
  const entity = readEntity(body);
  return entity ? { ok: true, data: fromWire(entity) } : { ok: false, kind: "server" };
}

function templatePath(id: string): string {
  return `${BASE_PATH}/${encodeURIComponent(id)}`;
}

/**
 * Fetched once with limit=200 and handled client-side — a school has a
 * handful of templates. include_inactive=true so archived ones are listed
 * too (the catalog shows them; the School Type picker keeps an archived
 * current assignment visible). A fresh tenant just gets fewer rows.
 */
async function list(): Promise<CrudResult<ResultTemplate[]>> {
  return sendCatalogRequest(channel, "GET", `${BASE_PATH}?page=1&limit=200&include_inactive=true`, undefined, (body) => ({
    ok: true,
    data: readListItems(body).map(fromWire),
  }));
}

async function create(input: ResultTemplateInput): Promise<CrudResult<ResultTemplate>> {
  return sendCatalogRequest(channel, "POST", BASE_PATH, toWire(input), entityResult);
}

async function update(id: string, input: ResultTemplateInput): Promise<CrudResult<ResultTemplate>> {
  return sendCatalogRequest(channel, "PUT", templatePath(id), toWire(input), entityResult);
}

/** Archive — the catalog never hard-deletes. */
async function remove(id: string): Promise<CrudResult<void>> {
  return sendCatalogRequest(channel, "DELETE", templatePath(id), undefined, () => ({ ok: true, data: undefined }));
}

/**
 * Make this THE default: a PARTIAL PUT { is_default: true } (the backend
 * clears the previous default). Partial on purpose — the backend's PUT
 * keeps omitted fields, while a full body would send layout_definition
 * null, which it rejects. The mock merges partial bodies the same way.
 */
async function setDefault(template: ResultTemplate): Promise<CrudResult<ResultTemplate>> {
  return sendCatalogRequest(channel, "PUT", templatePath(template.id), { is_default: true }, entityResult);
}

/**
 * Write actions the catalog screen may offer. On tenants, create / edit
 * stay hidden until their bodies are reconciled with the backend (see the
 * header); archive and set-default remain. The dev-bypass mock supports all.
 */
const capabilities = { create: USE_MOCK, setDefault: true };

export const resultTemplatesService: CrudService<ResultTemplate, ResultTemplateInput, ResultTemplateInput> & {
  setDefault: typeof setDefault;
  capabilities: typeof capabilities;
} = {
  queryKey: resultTemplatesQueryKey,
  capabilities,
  list,
  create,
  update,
  remove,
  setDefault,
};
