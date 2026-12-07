import type { CrudResult } from "@/lib/setup/crudTypes";
import { readListItems, realTransport, sendCatalogRequest, str } from "@/lib/setup/assessmentConfiguration/templateCatalog";

/**
 * Grading scales — READ ONLY, and only for the Assessment Types grading-
 * scale picker (an assessment structure's create REQUIRES
 * grading_scale_id). Grade Scales management itself is not wired here.
 *
 *   GET erp/grading-scales?page=&limit=  (backend src/modules/grading-scales, 7e1ec0a)
 *     -> { items: [{ id, name, description, scale_type general|attainment,
 *          is_default, is_active, band_count, bands[] }], total, page, limit, has_more }
 *
 * Every school is seeded with a General scale (A1–F9, the default) plus the
 * KS3 and GCSE attainment scales. Real transport only: under
 * DEV_AUTH_BYPASS it answers devBypassUnavailable (the picker is hidden
 * there — the structures mock doesn't need a scale).
 */
export type GradingScaleType = "general" | "attainment";

export type GradingScale = {
  id: string;
  name: string;
  scale_type: GradingScaleType;
  is_default: boolean;
  is_active: boolean;
};

export const gradingScalesQueryKey = ["setup", "gradingScales"] as const;

function fromWire(value: unknown): GradingScale {
  const r = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    id: str(r.id),
    name: str(r.name),
    scale_type: r.scale_type === "attainment" ? "attainment" : "general",
    is_default: r.is_default === true,
    is_active: r.is_active !== false,
  };
}

export async function listGradingScales(): Promise<CrudResult<GradingScale[]>> {
  return sendCatalogRequest(
    { transport: realTransport, isMock: false },
    "GET",
    "erp/grading-scales?page=1&limit=200",
    undefined,
    (body) => ({ ok: true, data: readListItems(body).map(fromWire) }),
  );
}

/** The scale a new structure starts on: the default General scale, else the first active General one. */
export function defaultGradingScaleId(scales: GradingScale[]): string {
  const general = scales.filter((scale) => scale.is_active && scale.scale_type === "general");
  return (general.find((scale) => scale.is_default) ?? general[0])?.id ?? "";
}
