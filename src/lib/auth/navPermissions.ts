import type { AuthUser } from "@/lib/auth/AuthProvider";

/**
 * SUBMENU-LEVEL nav gating (the new default): every nav entry that needs
 * one names its OWN permission key, not just its top-level menu's.
 *
 * The backend submenu keys are being added by Muntajir, so each entry
 * also names a `fallback` (normally its parent menu's key) used until its
 * own key is live. The rule, in order:
 *
 *   1. No `permission` on the entry            -> shown.
 *   2. The user carries no permission list yet -> shown. Nothing in the
 *      app enforces permissions today, and the login / auth-me payload
 *      doesn't carry them yet — hiding everything would lock people out.
 *   3. The entry's key is in LIVE_PERMISSION_KEYS -> shown iff the user
 *      has that key.
 *   4. Not live yet -> shown iff the user has the `fallback` key (or
 *      shown when there's no fallback).
 *
 * FLAGGED (Matthew / Muntajir): the key names below are PROPOSED, and
 * the user's permissions are read tolerantly from `user.permissions`
 * (array of "module.action" strings) — reconcile both on the deployed
 * tenant. Add a key to LIVE_PERMISSION_KEYS once the backend ships it.
 */
export type NavPermission = { key: string; fallback?: string };

/** Submenu keys the backend has confirmed. Empty until Muntajir's keys ship. */
export const LIVE_PERMISSION_KEYS: ReadonlySet<string> = new Set<string>([]);

/** PROPOSED keys for the entries this increment gates. */
export const NAV_PERMISSIONS = {
  examViewResults: { key: "exam.view_results", fallback: "exam.view" },
  setupGrades: { key: "assessment_config.grades", fallback: "assessment_config.view" },
  setupAttainmentGrades: { key: "assessment_config.attainment_grades", fallback: "assessment_config.view" },
  setupProgressGrades: { key: "assessment_config.progress_grades", fallback: "assessment_config.view" },
  setupPsychomotorSkills: { key: "assessment_config.psychomotor_skills", fallback: "assessment_config.view" },
  setupAffectiveDomain: { key: "assessment_config.affective_domain", fallback: "assessment_config.view" },
  examList: { key: "exam.list", fallback: "exam.view" },
  hrAssignmentReview: { key: "hr.assignment_review", fallback: "hr.view" },
  // Report Progression (group-credential sub-menu keys): the tab, then one per action.
  examReportProgression: { key: "exam.report_progression.view", fallback: "exam.view" },
  examReportProgressionPublish: { key: "exam.report_progression.publish", fallback: "exam.view" },
  examReportProgressionStamp: { key: "exam.report_progression.stamp", fallback: "exam.view" },
  examReportProgressionSend: { key: "exam.report_progression.send", fallback: "exam.view" },
  // Admin Panel › Parents (group-credential sub-menu keys): the page, then every write (add / edit / delete / link / unlink).
  adminPanelParents: { key: "admin_panel.parents.view", fallback: "admin_panel.view" },
  adminPanelParentsManage: { key: "admin_panel.parents.manage", fallback: "admin_panel.view" },
  // Overview › Quick Actions — one per action. The page itself is open to any
  // logged-in user; only the shortcuts are gated (fallbacks = the target module's view key).
  quickAddStudent: { key: "students.create", fallback: "students.view" },
  quickCreateExam: { key: "exam.list.create", fallback: "exam.view" },
  quickGenerateReport: { key: "exam.report_progression.view", fallback: "exam.view" },
  quickMarkAttendance: { key: "attendance.mark", fallback: "attendance.view" },
  quickSendNotice: { key: "communications.send", fallback: "communications.view" },
  quickAddCourse: { key: "academic_structure.subjects.manage", fallback: "academic_structure.view" },
} satisfies Record<string, NavPermission>;

/** The user's permission keys, or null when the payload carries none. */
export function readUserPermissions(user: AuthUser | null): ReadonlySet<string> | null {
  const raw = user?.permissions;
  if (!Array.isArray(raw)) return null;
  return new Set(raw.filter((value): value is string => typeof value === "string"));
}

/**
 * Master switch for the gating above — OFF. Once Track B shipped, login /
 * auth-me started carrying a permission list, which armed rules 3–4
 * against the PROPOSED key names. Those don't match the live keys, so
 * gated entries (Exam List, Results, Setup grade screens, Report
 * Progression, Quick Actions, …) vanished even for school admins.
 * Until the live keys are confirmed and mapped above, every entry is
 * shown (the pre-Track-B behaviour); the backend still enforces writes.
 * Flip to true once NAV_PERMISSIONS / LIVE_PERMISSION_KEYS match the
 * live keys.
 */
export const NAV_GATING_ENABLED = false;

export function canSeeNavEntry(permission: NavPermission | undefined, granted: ReadonlySet<string> | null): boolean {
  if (!NAV_GATING_ENABLED) return true;
  if (!permission || !granted) return true;
  if (LIVE_PERMISSION_KEYS.has(permission.key)) return granted.has(permission.key);
  return permission.fallback ? granted.has(permission.fallback) : true;
}
