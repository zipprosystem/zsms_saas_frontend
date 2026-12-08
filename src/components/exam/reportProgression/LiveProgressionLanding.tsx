"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { throwIfTransient } from "@/lib/setup/crudTypes";
import { NAV_PERMISSIONS } from "@/lib/auth/navPermissions";
import { SelectField } from "@/components/ui/Select";
import { failureMessage, Notice } from "@/components/exam/examEntryShared";
import { reportProgressionClassHref } from "@/components/exam/examTabsConfig";
import {
  getProgressionArms,
  isProgressionPoint,
  liveProgressionQueryKeys,
  type ProgressionArmCard,
  type ProgressionPoint,
} from "@/lib/exam/reportProgression/reportProgressionApi";
import { PointSelect, ProgressionBar, useCanSee } from "@/components/exam/reportProgression/progressionShared";

/**
 * Report Progression landing on the deployed backend (EXAM_LIVE.rpProgress):
 * the View Results list layout — filters (year, term, point, class), then
 * each CLASS as a section header over a grid of its ARM cards. A card is
 * one arm: label, mode, the backend's progression % and "View Class
 * Progression" (that arm's view). Grouping is for navigation only; every
 * arm is read and shown on its own.
 * URL: ?year&term (term SLOT: First / Second / Third)&point&class.
 */
export function LiveProgressionLanding() {
  const t = useTranslations();
  const k = (key: string, values?: Record<string, string | number>) => t(`exam.reportProgression.${key}`, values);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const canView = useCanSee(NAV_PERMISSIONS.examReportProgression);

  const year = searchParams.get("year") ?? "";
  const term = searchParams.get("term") ?? "";
  const pointParam = searchParams.get("point");
  const point: ProgressionPoint = isProgressionPoint(pointParam) ? pointParam : "ca";
  const classParam = searchParams.get("class") ?? "";

  const navigate = (patch: Record<string, string>) => {
    const next = new URLSearchParams(searchParams.toString());
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  };

  const query = useQuery({
    queryKey: liveProgressionQueryKeys.arms(year, term, point),
    queryFn: () => getProgressionArms(year, term, point).then(throwIfTransient),
    enabled: canView,
  });
  const data = query.data?.ok ? query.data.data : null;

  if (!canView) return <Notice tone="warning">{k("noAccess")}</Notice>;

  const classes: Array<{ id: string; name: string }> = [];
  for (const item of data?.items ?? []) if (!classes.some((cls) => cls.id === item.class_id)) classes.push({ id: item.class_id, name: item.class_name });
  const classFilter = classes.some((cls) => cls.id === classParam) ? classParam : "";
  const groups = classes
    .filter((cls) => !classFilter || cls.id === classFilter)
    .map((cls) => ({ ...cls, arms: (data?.items ?? []).filter((item) => item.class_id === cls.id) }));
  const unavailable = classes.filter((cls) => data?.unavailable_class_ids.includes(cls.id)).map((cls) => cls.name);

  const armHref = (item: ProgressionArmCard) =>
    `${reportProgressionClassHref(item.class_id)}?${new URLSearchParams({
      year: data?.academic_year_id ?? year,
      term: item.term_id,
      arm: item.class_arm_id,
      point,
    })}`;

  let body;
  if (query.isPending) {
    body = <Notice>{t("exam.marks.loading")}</Notice>;
  } else if (!data) {
    body = <Notice tone="error">{failureMessage(query.data, t) ?? t("setup.dataTable.errors.loadFailed")}</Notice>;
  } else if (groups.length === 0) {
    body = <Notice>{data.full_scope ? k("empty.noClasses") : k("empty.noScope")}</Notice>;
  } else {
    body = (
      <>
        {unavailable.length > 0 ? <Notice tone="warning">{k("live.someUnavailable", { classes: unavailable.join(", ") })}</Notice> : null}
        {groups.map((group) => (
          <section key={group.id} aria-labelledby={`progression-class-${group.id}`} className="flex flex-col gap-3">
            <h3 id={`progression-class-${group.id}`} className="text-sm font-semibold uppercase tracking-wide text-text-secondary">
              {group.name}
            </h3>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {group.arms.map((item) => {
                const label = t("exam.viewResults.armName", { class: item.class_name, arm: item.arm_name });
                return (
                  <article key={item.class_arm_id} className="flex flex-col gap-4 rounded-xl border border-border bg-surface p-5 shadow-sm">
                    <div className="flex flex-col gap-0.5">
                      <h4 className="text-base font-semibold text-text-primary">{label}</h4>
                      <p className="text-xs text-text-muted">{t(`exam.results.modes.${item.assessment_mode}`)}</p>
                    </div>
                    {item.progression_percent === null ? (
                      <p className="text-sm text-text-muted">{k("live.unavailable")}</p>
                    ) : (
                      <ProgressionBar percent={item.progression_percent} label={k("card.progressionOf", { class: label })} />
                    )}
                    <Link
                      href={armHref(item)}
                      className="mt-auto inline-flex h-10 items-center justify-center rounded-md bg-brand-tint px-4 text-sm font-medium text-accent transition-colors hover:bg-accent hover:text-on-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2"
                    >
                      {k("card.view")}
                    </Link>
                  </article>
                );
              })}
            </div>
          </section>
        ))}
      </>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold text-text-primary">{k("title")}</h2>
        <p className="text-sm text-text-secondary">{k("subtitle")}</p>
      </div>
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-border bg-surface p-4 sm:grid-cols-2 lg:grid-cols-4">
        <SelectField
          id="progression-year"
          label={t("exam.marks.filters.year")}
          value={data?.academic_year_id ?? year}
          disabled={!data}
          onChange={(event) => navigate({ year: event.target.value, term: "", class: "" })}
        >
          {(data?.years ?? []).map((item) => (
            <option key={item.id} value={item.id}>
              {item.is_current ? t("exam.marks.filters.currentYear", { name: item.name }) : item.name}
            </option>
          ))}
        </SelectField>
        <SelectField
          id="progression-term"
          label={t("exam.marks.filters.term")}
          value={data?.term_id ?? term}
          disabled={!data || data.terms.length === 0}
          onChange={(event) => navigate({ term: event.target.value })}
        >
          {(data?.terms ?? []).map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </SelectField>
        <PointSelect id="progression-point" value={point} onChange={(value) => navigate({ point: value })} />
        <SelectField id="progression-class" label={t("exam.marks.filters.class")} value={classFilter} onChange={(event) => navigate({ class: event.target.value })}>
          <option value="">{k("filters.allClasses")}</option>
          {classes.map((cls) => (
            <option key={cls.id} value={cls.id}>
              {cls.name}
            </option>
          ))}
        </SelectField>
      </div>
      {body}
    </div>
  );
}
