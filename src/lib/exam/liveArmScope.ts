import type { AssessmentMode } from "@/lib/setup/assessmentConfiguration/assessmentStructure";
import type { ExamEntryOptions } from "@/lib/exam/examTypes";

/**
 * The caller's arms for one term SLOT, built client-side from the live
 * entry-options (classes + arms in scope; the year's class terms from
 * exam class-cards — see examApi liveEntryOptions). Shared by View Results
 * and Report Progression: neither backend list carries years / terms /
 * scope, so both build their cards this way.
 *
 * Class terms are per class, so the term picker is a SLOT (First / Second /
 * Third, by term_type; the term's name when a term has none) and each arm
 * carries its own class's class term for that slot. A class with no class
 * term in the slot has no arms listed. Order: entry-options' class order,
 * then its arm order.
 */
export type LiveArm = {
  class_id: string;
  class_name: string;
  class_arm_id: string;
  arm_name: string;
  assessment_mode: AssessmentMode;
  /** The arm's class term (class_terms.id) for the slot. */
  term_id: string;
  term_name: string;
};

export type LiveArmScope = {
  /** The slots, First → Second → Third; each named after its first class term. */
  slots: Array<{ id: string; name: string }>;
  /** The chosen slot (the requested one, else the first). "" when the year has no terms. */
  slot: string;
  arms: LiveArm[];
};

function slotOf(term: { name: string; term_type?: string }): string {
  return term.term_type || term.name;
}

export function liveArmsForSlot(options: ExamEntryOptions, slotId: string): LiveArmScope {
  // Terms arrive First -> Second -> Third; a slot is named after its first class term.
  const slots: Array<{ id: string; name: string }> = [];
  for (const term of options.terms) {
    const id = slotOf(term);
    if (id && !slots.some((slot) => slot.id === id)) slots.push({ id, name: term.name });
  }
  const slot = slots.some((item) => item.id === slotId) ? slotId : (slots[0]?.id ?? "");

  const arms: LiveArm[] = [];
  for (const cls of options.classes) {
    const term = options.terms.find((item) => item.class_id === cls.id && slotOf(item) === slot);
    if (!term) continue;
    for (const arm of cls.arms) {
      arms.push({
        class_id: cls.id,
        class_name: cls.name,
        class_arm_id: arm.id,
        arm_name: arm.name,
        assessment_mode: cls.assessment_mode ?? "component_based",
        term_id: term.id,
        term_name: term.name,
      });
    }
  }
  return { slots, slot, arms };
}
