"use client";

import { useQuery } from "@tanstack/react-query";
import { STRUCTURAL_STALE_TIME_MS } from "@/lib/queryClient";
import { throwIfTransient } from "@/lib/setup/crudTypes";
import type { AssessmentMode } from "@/lib/setup/assessmentConfiguration/assessmentStructure";
import { resultTemplatesService } from "@/lib/setup/assessmentConfiguration/resultTemplatesApi";
import { schoolTypesService } from "@/lib/setup/academicStructure/schoolTypesApi";
import type { SchoolClass } from "@/lib/setup/academicStructure/classesApi";

/**
 * A class's assessment mode — General (component_based) or British
 * (grade_based) — derived the way the backend derives it
 * (exams/class-assessment-mode.ts, 7e1ec0a): class -> its School Type ->
 * the School Type's Result Template -> the template's assessment_mode
 * (resultTemplatesApi.ts already folds in "modern_generic and no mode are
 * General"). A School Type with no template, or a template that isn't
 * listed, is General — same as the backend's LEFT JOIN default.
 *
 * Returns null until both lists have loaded (or when either failed), so a
 * caller can treat "unknown" conservatively instead of guessing.
 */
export function useClassAssessmentModes(classes: SchoolClass[]): ((classId: string) => AssessmentMode | null) | null {
  const schoolTypesQuery = useQuery({
    queryKey: schoolTypesService.queryKey,
    queryFn: () => schoolTypesService.list().then(throwIfTransient),
    staleTime: STRUCTURAL_STALE_TIME_MS,
  });
  const templatesQuery = useQuery({
    queryKey: resultTemplatesService.queryKey,
    queryFn: () => resultTemplatesService.list().then(throwIfTransient),
    staleTime: STRUCTURAL_STALE_TIME_MS,
  });
  if (!schoolTypesQuery.data?.ok || !templatesQuery.data?.ok) return null;

  const templateMode = new Map(templatesQuery.data.data.map((template) => [template.id, template.assessment_mode]));
  const typeTemplate = new Map(schoolTypesQuery.data.data.map((type) => [type.id, type.result_template_id]));
  const classType = new Map(classes.map((cls) => [cls.id, cls.school_type_id]));

  return (classId) => {
    if (!classType.has(classId)) return null;
    const templateId = typeTemplate.get(classType.get(classId) ?? "") ?? null;
    return (templateId ? templateMode.get(templateId) : undefined) ?? "component_based";
  };
}
