"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import { throwIfTransient } from "@/lib/setup/crudTypes";
import { STRUCTURAL_STALE_TIME_MS } from "@/lib/queryClient";
import { searchSubjects, subjectSearchQueryKey } from "@/lib/hr/staffRecordsApi";
import { classSubjectsQueryKey, fetchClassSubjectsForYear } from "@/lib/setup/academicStructure/classSubjectsApi";
import { subjectsMasterService } from "@/lib/setup/academicStructure/subjectsMasterApi";

const DEBOUNCE_MS = 300;

type SubjectSearchSelectProps = {
  id: string;
  yearId: string;
  classId: string;
  value: string;
  /** Name for the saved value, so it shows before any search has run. */
  valueName: string | null;
  /** A pick that repeats another row's subject + arm is rejected by the caller (the row shows why). */
  onChange: (subjectId: string) => void;
  disabled?: boolean;
};

/**
 * Subject picker for a staff subject assignment, limited to the subjects
 * the row's CLASS takes in the selected year: the year's Class Subjects
 * (erp/class-subjects, same query key and cache as Setup › Class Subjects
 * and Subject Enrolment) filtered to class_id, with names from the subject
 * masters. Class Subjects are per class, not per arm, so picking an arm
 * doesn't narrow the list further. Typing filters locally.
 *
 * Fallback: if the Class Subjects list can't be read, the picker uses the
 * backend's server-side subject search (staffRecordsApi.searchSubjects,
 * erp/subject-masters with class_id), which isn't guaranteed to filter by
 * class. No class selected = disabled, with a "select a class first" hint.
 */
export function SubjectSearchSelect({ id, yearId, classId, value, valueName, onChange, disabled }: SubjectSearchSelectProps) {
  const t = useTranslations();
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const active = !disabled && !!classId;

  const classSubjectsQuery = useQuery({
    queryKey: classSubjectsQueryKey(yearId),
    queryFn: () => fetchClassSubjectsForYear(yearId).then(throwIfTransient),
    enabled: active,
    staleTime: STRUCTURAL_STALE_TIME_MS,
  });
  const subjectsMasterQuery = useQuery({
    queryKey: subjectsMasterService.queryKey,
    queryFn: () => subjectsMasterService.list().then(throwIfTransient),
    enabled: active,
    staleTime: STRUCTURAL_STALE_TIME_MS,
  });
  // Class-scoped when both lists read; otherwise fall back to the server search.
  const scoped = classSubjectsQuery.data?.ok === true && subjectsMasterQuery.data?.ok === true;
  const scopedPending = active && (classSubjectsQuery.isPending || subjectsMasterQuery.isPending);
  const useFallback = active && !scoped && !scopedPending;

  const params = { search, academicYearId: yearId, classId };
  const searchQuery = useQuery({
    queryKey: subjectSearchQueryKey(params),
    queryFn: () => searchSubjects(params).then(throwIfTransient),
    enabled: useFallback,
    staleTime: 60_000,
  });

  let options: { value: string; label: string }[] = [];
  if (scoped && classSubjectsQuery.data?.ok && subjectsMasterQuery.data?.ok) {
    const names = new Map(subjectsMasterQuery.data.data.map((subject) => [subject.id, subject.name]));
    const seen = new Set<string>();
    for (const row of classSubjectsQuery.data.data) {
      if (row.class_id !== classId || seen.has(row.subject_master_id)) continue;
      seen.add(row.subject_master_id);
      options.push({ value: row.subject_master_id, label: names.get(row.subject_master_id) ?? "—" });
    }
    options.sort((a, b) => a.label.localeCompare(b.label));
  } else if (useFallback && searchQuery.data?.ok) {
    options = searchQuery.data.data.map((subject) => ({ value: subject.id, label: subject.name }));
  }
  // Keep the saved subject selectable/labelled even when it isn't in the current list.
  if (value && !options.some((option) => option.value === value)) {
    options.unshift({ value, label: valueName ?? "—" });
  }

  const loading = options.length === 0 && (scopedPending || (useFallback && searchQuery.isFetching));

  return (
    <SearchableSelect
      id={id}
      label={t("hr.wizard.fields.subject.label")}
      placeholder={classId ? t("hr.wizard.fields.subject.searchPlaceholder") : t("hr.wizard.fields.subject.selectClassFirst")}
      options={options}
      value={value}
      onChange={onChange}
      onQueryChange={useFallback ? setTyped : undefined}
      disabled={disabled || !classId}
      loading={loading}
      loadingLabel={t("hr.common.loading")}
      noOptionsLabel={t("hr.wizard.fields.subject.noMatches")}
    />
  );
}
