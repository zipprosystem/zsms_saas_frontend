"use client";

import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { STRUCTURAL_STALE_TIME_MS } from "@/lib/queryClient";
import { throwIfTransient } from "@/lib/setup/crudTypes";
import { schoolTypesService } from "@/lib/setup/academicStructure/schoolTypesApi";
import type { ReportVariant } from "@/lib/exam/report/reportPayload";
import type { ClassProgression, ProgressionPoint, ProgressionStudent } from "@/lib/exam/reportProgression/reportProgressionApi";
import { variantOfPoint } from "@/lib/exam/reportProgression/reportProgressionApi";
import {
  getLiveReportPreview,
  liveReportPreviewEnabled,
  liveReportPreviewQueryKey,
  type LivePreviewContext,
} from "@/lib/exam/reportProgression/liveReportPreviewApi";

/**
 * StudentReportViewer's `source` for Report Progression on the deployed
 * backend: GET erp/report-cards/preview (read-only), mapped onto the
 * template payload. undefined = not live (the viewer keeps its mock read).
 * The template comes from the class's School Type (as View Details' comment
 * slots do); a School Types read that fails leaves it unassigned and the
 * viewer says so.
 */
export function useLiveReportSource(
  arm: ClassProgression | null,
  row: Pick<ProgressionStudent, "student_id" | "admission_no" | "stamped"> | null,
  point: ProgressionPoint,
  examId?: string | null,
) {
  const queryClient = useQueryClient();
  return useMemo(() => {
    if (!liveReportPreviewEnabled() || !arm?.arm || !row) return undefined;
    const liveArm = arm.arm;
    const base: Omit<LivePreviewContext, "templateId"> = {
      armId: liveArm.class_arm_id,
      termId: arm.term_id,
      termName: arm.term_name,
      yearId: arm.academic_year_id,
      yearName: arm.years.find((year) => year.id === arm.academic_year_id)?.name ?? "",
      className: liveArm.class_name,
      armName: liveArm.arm_name,
      assessmentMode: liveArm.assessment_mode === "grade_based" ? "grade_based" : "component_based",
      admissionNo: row.admission_no,
      stamped: !!row.stamped,
      examId: examId || null,
    };
    const variantOf = (variant: ReportVariant | null): ReportVariant => variant ?? variantOfPoint(point);
    const templateIdOf = async (): Promise<string | null> => {
      if (!arm.school_type_id) return null;
      try {
        const types = await queryClient.fetchQuery({
          queryKey: schoolTypesService.queryKey,
          queryFn: () => schoolTypesService.list().then(throwIfTransient),
          staleTime: STRUCTURAL_STALE_TIME_MS,
        });
        return types.ok ? (types.data.find((type) => type.id === arm.school_type_id)?.result_template_id ?? null) : null;
      } catch {
        return null;
      }
    };
    return {
      queryKey: (variant: ReportVariant | null) => liveReportPreviewQueryKey(row.student_id, { ...base, templateId: null }, variantOf(variant)),
      load: async (variant: ReportVariant | null) =>
        getLiveReportPreview(row.student_id, { ...base, templateId: await templateIdOf() }, variantOf(variant)),
    };
  }, [arm, row, point, examId, queryClient]);
}
