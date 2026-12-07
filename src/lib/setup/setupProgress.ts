import { useQueries, useQuery } from "@tanstack/react-query";
import { useAcademicYear } from "@/lib/academicYear/AcademicYearContext";
import { PROGRESS_STALE_TIME_MS } from "@/lib/queryClient";
import { throwIfTransient } from "@/lib/setup/crudTypes";
import { academicYearsService } from "@/lib/setup/academicStructure/academicYearsApi";
import { awardBodiesService } from "@/lib/setup/academicStructure/awardBodiesApi";
import { schoolTypesService } from "@/lib/setup/academicStructure/schoolTypesApi";
import { createClassesService } from "@/lib/setup/academicStructure/classesApi";
import { fetchSectionsForClass, sectionsQueryKey } from "@/lib/setup/academicStructure/sectionsApi";
import { classTermsQueryKey, fetchTermsForClass } from "@/lib/setup/academicStructure/classTermsApi";
import { departmentsService } from "@/lib/setup/academicStructure/departmentsApi";
import { subjectsMasterService } from "@/lib/setup/academicStructure/subjectsMasterApi";
import { classSubjectsQueryKey, fetchClassSubjectsForYear } from "@/lib/setup/academicStructure/classSubjectsApi";
import { createClassSubjectGroupService } from "@/lib/setup/academicStructure/classSubjectGroupingApi";
import { createStudentTermDetailService } from "@/lib/setup/academicStructure/studentTermDetailsApi";
import { listSubjectEnrolments, subjectEnrolmentsQueryKey } from "@/lib/setup/academicStructure/subjectEnrolmentApi";
import { staffPostsService } from "@/lib/hr/staffPostsApi";
import { permissionGroupsService } from "@/lib/hr/permissionGroupsApi";
import { assessmentStructuresMockService } from "@/lib/setup/assessmentConfiguration/assessmentStructuresApi";
import type { SetupItem } from "@/lib/setup/setupConfig";

/**
 * Product-owner rule: a setup item counts as configured once at least ONE
 * record exists in its list — we can't know how many classes/terms/etc. a
 * school actually needs, so one saved record is the signal. This only
 * applies to these BUILT, list-based CRUD screens; items with no live
 * check (School Settings' already-real single-instance screens, and
 * not-yet-built stubs) keep using their own static `item.done` — see
 * isSetupItemComplete().
 *
 * react-query retrofit: every check below reuses the EXACT query key its
 * own real Setup screen uses (academicYearsService.queryKey, etc.), via
 * `select` to derive just a boolean from the same cached list — there's no
 * separate "progress" cache. That means visiting Academic Years' screen
 * and this checklist share one fetch, and creating a record on the screen
 * (which invalidates that key) flips the checklist's checkmark without a
 * separate refetch of its own. `select` runs per-observer, not on the
 * shared cache entry itself, so the screen's own (unselected) query and
 * this boolean-selecting one coexist against the same underlying data
 * without conflict — and PROGRESS_STALE_TIME_MS here can be shorter than
 * the screen's own STRUCTURAL_STALE_TIME_MS, since this is the one place a
 * user actively watches for a just-made change to reflect.
 *
 * The old Record<string, ExistenceChecker> registry doesn't fit a
 * hook-based model (hooks can't be called dynamically in a loop over a
 * Record) — this set is now just the "which items have a live check"
 * lookup isSetupItemComplete() needs; the actual fetching is explicit
 * per-entity hook calls below.
 */
const ITEMS_WITH_LIVE_CHECK = new Set([
  "academicYears",
  "awardBodies",
  "schoolTypes",
  "classes",
  "classArms",
  "classTerms",
  "departments",
  "subjectsMaster",
  "classSubjects",
  "classSubjectGrouping",
  "studentTermDetails",
  "subjectEnrolment",
  "staffPosts",
  "permissionGroups",
  "assessmentTypes",
]);

export type SetupProgressState =
  | { status: "loading" }
  | { status: "loaded"; completedKeys: Set<string> };

export function useSetupProgress(): SetupProgressState {
  const { selectedYearId: yearId } = useAcademicYear();

  const academicYearsQuery = useQuery({
    queryKey: academicYearsService.queryKey,
    queryFn: () => academicYearsService.list().then(throwIfTransient),
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  const awardBodiesQuery = useQuery({
    queryKey: awardBodiesService.queryKey,
    queryFn: () => awardBodiesService.list().then(throwIfTransient),
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  const schoolTypesQuery = useQuery({
    queryKey: schoolTypesService.queryKey,
    queryFn: () => schoolTypesService.list().then(throwIfTransient),
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  // Raw (unselected) — classArms below needs the actual class list to know
  // which classes to check sections for, not just a boolean, so this one
  // stays a plain CrudResult and gets its own boolean derived separately.
  const classesService = yearId ? createClassesService(yearId) : null;
  const classesQuery = useQuery({
    queryKey: classesService?.queryKey ?? ["setup", "classes", "none"],
    queryFn: () => classesService!.list().then(throwIfTransient),
    enabled: !!classesService,
    staleTime: PROGRESS_STALE_TIME_MS,
  });
  const classesExist = !!yearId && !!classesQuery.data?.ok && classesQuery.data.data.length > 0;

  // Sections have no "all sections for a school" endpoint (see
  // sectionsApi.ts) — a dependent query set: which classes to check isn't
  // known until classesQuery itself resolves. Same active-classes-only
  // scoping Class-arms' own screen uses (see its backend-limitation note).
  const activeClassIds =
    yearId && classesQuery.data?.ok ? classesQuery.data.data.filter((cls) => cls.is_active).map((cls) => cls.id) : [];
  const sectionQueries = useQueries({
    queries: activeClassIds.map((classId) => ({
      queryKey: sectionsQueryKey(classId),
      queryFn: () => fetchSectionsForClass(classId).then(throwIfTransient),
      select: (result: Awaited<ReturnType<typeof fetchSectionsForClass>>) => result.ok && result.data.length > 0,
      staleTime: PROGRESS_STALE_TIME_MS,
    })),
  });
  // Lenient by design (any one class having a section is enough), distinct
  // from the Class-arms screen's own stricter "any failed class fails the
  // whole merge" — that rule exists there because a partial list would
  // misrepresent the screen's contents; here we only need one true.
  const classArmsExist = !!yearId && sectionQueries.some((query) => query.data === true);

  // Class Terms — same dependent-query shape as classArms above, but
  // scoped to ALL of the year's classes (active and inactive), matching
  // the Class Terms screen's own read scope: unlike Sections, there's no
  // CONFIRMED backend limitation making an inactive class's terms
  // disappear, so a term on an inactive class should still count here.
  const allClassIds = yearId && classesQuery.data?.ok ? classesQuery.data.data.map((cls) => cls.id) : [];
  const classTermQueries = useQueries({
    queries: allClassIds.map((classId) => ({
      queryKey: classTermsQueryKey(classId),
      queryFn: () => fetchTermsForClass(classId).then(throwIfTransient),
      select: (result: Awaited<ReturnType<typeof fetchTermsForClass>>) => result.ok && result.data.length > 0,
      staleTime: PROGRESS_STALE_TIME_MS,
    })),
  });
  // Same lenient "any one class is enough" rule as classArms.
  const classTermsExist = !!yearId && classTermQueries.some((query) => query.data === true);

  // Departments/Subject Master — simple singleton lists, same shape as
  // Academic Years/Award Bodies/School Types above, no year-scoping needed.
  const departmentsQuery = useQuery({
    queryKey: departmentsService.queryKey,
    queryFn: () => departmentsService.list().then(throwIfTransient),
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  const subjectsMasterQuery = useQuery({
    queryKey: subjectsMasterService.queryKey,
    queryFn: () => subjectsMasterService.list().then(throwIfTransient),
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  // Class Subjects/Grouping — year-scoped like classes, but each has its
  // own single "list for the year" query (not per-class), so no dependent
  // useQueries fan-out is needed the way sections/terms need.
  const classSubjectsForYearQuery = useQuery({
    queryKey: yearId ? classSubjectsQueryKey(yearId) : ["setup", "classSubjects", "none"],
    queryFn: () => fetchClassSubjectsForYear(yearId!).then(throwIfTransient),
    enabled: !!yearId,
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  const classSubjectGroupService = yearId ? createClassSubjectGroupService(yearId) : null;
  const classSubjectGroupsQuery = useQuery({
    queryKey: classSubjectGroupService?.queryKey ?? ["setup", "classSubjectGroups", "none"],
    queryFn: () => classSubjectGroupService!.list().then(throwIfTransient),
    enabled: !!classSubjectGroupService,
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  // Student Term Details — year-scoped, single list() call (one
  // per-year endpoint, no dependent useQueries fan-out needed — same shape
  // as Class Subjects/Grouping above).
  const studentTermDetailService = yearId ? createStudentTermDetailService(yearId) : null;
  const studentTermDetailsQuery = useQuery({
    queryKey: studentTermDetailService?.queryKey ?? ["setup", "studentTermDetails", "none"],
    queryFn: () => studentTermDetailService!.list().then(throwIfTransient),
    enabled: !!studentTermDetailService,
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  // Subject Enrolment — year-scoped, single list() call. Note: a school
  // with zero ELECTIVE enrolments but students correctly receiving core
  // subjects (derive-at-read, never stored — see subjectEnrolmentApi.ts)
  // would show this as "not configured" even though core is working fine.
  // Accepted: "at least one record exists" is this app's one universal
  // completion signal, and core auto-inherit needs no explicit action to
  // work, so there's nothing a checklist item could meaningfully confirm
  // about it anyway.
  const subjectEnrolmentsQuery = useQuery({
    queryKey: yearId ? subjectEnrolmentsQueryKey(yearId) : ["setup", "subjectEnrolments", "none"],
    queryFn: () => listSubjectEnrolments(yearId!),
    enabled: !!yearId,
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  // HR masters (School Settings category) — school-scoped, not per-year.
  const staffPostsQuery = useQuery({
    queryKey: staffPostsService.queryKey,
    queryFn: () => staffPostsService.list().then(throwIfTransient),
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  const permissionGroupsQuery = useQuery({
    queryKey: permissionGroupsService.queryKey,
    queryFn: () => permissionGroupsService.list().then(throwIfTransient),
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  // Assessment Types (score structures) — school-scoped. Reads the MOCK
  // structures on purpose (assessmentStructuresMockService), like the
  // still-mock exam domains: the Assessment Types screen itself is live
  // (ASSESSMENT_STRUCTURES_LIVE), but this check stays on the mock until
  // it is flipped deliberately.
  const assessmentStructuresQuery = useQuery({
    queryKey: assessmentStructuresMockService.queryKey,
    queryFn: () => assessmentStructuresMockService.list().then(throwIfTransient),
    select: (result) => result.ok && result.data.length > 0,
    staleTime: PROGRESS_STALE_TIME_MS,
  });

  const sectionsStillLoading = activeClassIds.length > 0 && sectionQueries.some((query) => query.isPending);
  const classTermsStillLoading = allClassIds.length > 0 && classTermQueries.some((query) => query.isPending);
  const isLoading =
    academicYearsQuery.isPending ||
    awardBodiesQuery.isPending ||
    schoolTypesQuery.isPending ||
    departmentsQuery.isPending ||
    subjectsMasterQuery.isPending ||
    staffPostsQuery.isPending ||
    permissionGroupsQuery.isPending ||
    assessmentStructuresQuery.isPending ||
    (!!yearId &&
      (classesQuery.isPending ||
        sectionsStillLoading ||
        classTermsStillLoading ||
        classSubjectsForYearQuery.isPending ||
        classSubjectGroupsQuery.isPending ||
        studentTermDetailsQuery.isPending ||
        subjectEnrolmentsQuery.isPending));

  if (isLoading) return { status: "loading" };

  const completedKeys = new Set<string>();
  if (academicYearsQuery.data) completedKeys.add("academicYears");
  if (awardBodiesQuery.data) completedKeys.add("awardBodies");
  if (schoolTypesQuery.data) completedKeys.add("schoolTypes");
  if (classesExist) completedKeys.add("classes");
  if (classArmsExist) completedKeys.add("classArms");
  if (classTermsExist) completedKeys.add("classTerms");
  if (departmentsQuery.data) completedKeys.add("departments");
  if (subjectsMasterQuery.data) completedKeys.add("subjectsMaster");
  if (classSubjectsForYearQuery.data) completedKeys.add("classSubjects");
  if (classSubjectGroupsQuery.data) completedKeys.add("classSubjectGrouping");
  if (studentTermDetailsQuery.data) completedKeys.add("studentTermDetails");
  if (subjectEnrolmentsQuery.data) completedKeys.add("subjectEnrolment");
  if (staffPostsQuery.data) completedKeys.add("staffPosts");
  if (permissionGroupsQuery.data) completedKeys.add("permissionGroups");
  if (assessmentStructuresQuery.data) completedKeys.add("assessmentTypes");

  return { status: "loaded", completedKeys };
}

/**
 * The single source of truth for "is this setup item done" — used by both
 * the overall progress bar and each category's item rows, so they can
 * never disagree. Checker-covered items report not-complete while still
 * loading (never true, never a guess) rather than flashing a wrong state.
 */
export function isSetupItemComplete(item: SetupItem, progress: SetupProgressState): boolean {
  if (!ITEMS_WITH_LIVE_CHECK.has(item.key)) return item.done;
  return progress.status === "loaded" && progress.completedKeys.has(item.key);
}
