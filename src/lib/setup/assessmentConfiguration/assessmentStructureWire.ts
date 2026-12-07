import {
  ASSESSMENT_MODES,
  BREAKDOWN_MODES,
  type AssessmentStructure,
} from "@/lib/setup/assessmentConfiguration/assessmentStructure";

/**
 * Reads the DEPLOYED backend's structure shape (erp/assessment-structures
 * rows, and the frozen snapshot an exam's marks carry) into the app's
 * AssessmentStructure. One reader for both, so the Setup screen and Manage
 * Exam Result can never parse the tree differently.
 *
 * The real tree is `nested_components` — { id, name, category ca|exam,
 * max_score, weight, display_order, breakdown none|sum|weighted,
 * subfields: [{ id, name, max_score, weight, display_order }] }. Rows also
 * carry a flat `components` CA1..EXAM projection (empty for custom names):
 * never read it. Numbers may arrive as JSON numbers or numeric strings.
 *
 * Values are returned AS STORED (the backend always has a weight). The
 * Setup API maps "weight = max" back to the model's null on top of this
 * (assessmentStructuresApi.ts); the exam snapshot keeps them raw.
 *
 * Dependency-free on purpose (no exam / mock imports): examApi.ts and
 * assessmentStructuresApi.ts both use it, and the exam mock imports the
 * structures API, so a reader in examApi would be an import cycle.
 */

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function s(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function wireNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

export function nestedStructureFromWire(value: unknown): AssessmentStructure {
  const r = rec(value);
  return {
    id: s(r.id),
    name: s(r.name),
    mode: ASSESSMENT_MODES.find((mode) => mode === r.mode) ?? "component_based",
    is_default: r.is_default === true,
    is_active: r.is_active !== false,
    is_grade_book: r.is_grade_book === true,
    grading_scale_id: s(r.grading_scale_id) || null,
    components: arr(r.nested_components)
      .map((item) => {
        const c = rec(item);
        return {
          id: s(c.id),
          name: s(c.name),
          category: c.category === "ca" ? ("ca" as const) : ("exam" as const),
          max: wireNumber(c.max_score) ?? 0,
          weight: wireNumber(c.weight),
          display_order: wireNumber(c.display_order) ?? 0,
          breakdown: BREAKDOWN_MODES.find((mode) => mode === c.breakdown) ?? "none",
          subfields: arr(c.subfields)
            .map((sub) => {
              const f = rec(sub);
              return {
                id: s(f.id),
                name: s(f.name),
                max: wireNumber(f.max_score) ?? 0,
                weight: wireNumber(f.weight),
                display_order: wireNumber(f.display_order) ?? 0,
              };
            })
            .sort((a, b) => a.display_order - b.display_order),
        };
      })
      .sort((a, b) => a.display_order - b.display_order),
  };
}
