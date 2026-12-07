import type { ReactNode } from "react";
import { isClientErrorStatus, TransientQueryError } from "@/lib/queryClient";
import type { ExportConfig } from "@/lib/export/exportTypes";

/**
 * Shared shape for the ~29 Setup CRUD screens (Setup-1 establishes the
 * pattern with Academic Years). A new screen provides: columns, a
 * CrudService, a form-fields renderer, and rowActions — everything else
 * (table, search, filters, pagination, add/edit panel, confirm dialog) is
 * generic. See CrudScreen.tsx, DataTable.tsx, useCrudTable.ts.
 */

export type ColumnDef<T> = {
  key: string;
  header: string;
  /** `index` is the row's position in the currently rendered page — most columns ignore it; it exists for e.g. an "S/N" column. */
  render: (row: T, index: number) => ReactNode;
  className?: string;
};

/** A card's fixed layout (title/description/badge/tags), for screens whose Figma is a card grid rather than a table — e.g. School Types. */
export type CardFieldsDef<T> = {
  title: (row: T) => string;
  description?: (row: T) => string | null | undefined;
  badge?: (row: T) => ReactNode;
  /** Rendered as a row of small pill chips between the description and the actions footer — e.g. School Types' active class chips. */
  tags?: (row: T) => string[];
  /** Full-bleed block at the top of the card — e.g. the template catalogs' preview thumbnails. */
  media?: (row: T) => ReactNode;
};

// A discriminated union rather than two optional props on CrudScreen — a
// screen provides exactly one display shape, enforced at the type level
// (can't accidentally pass both `columns` and `card`, or neither).
export type CrudDisplay<T> =
  | { mode: "table"; columns: ColumnDef<T>[] }
  | { mode: "cards"; card: CardFieldsDef<T> };

export type FilterOption = { value: string; label: string };
export type FilterDef = { key: string; label: string; options: FilterOption[] };

export type RowAction<T> = {
  key: string;
  label: string;
  onClick: (row: T) => void;
  variant?: "default" | "danger";
  disabled?: boolean;
  /** Shown as the button's title attribute when disabled — e.g. "Can't delete the active year". */
  disabledReason?: string;
  /** Present -> ConfirmDialog shows before onClick runs. Absent -> onClick runs immediately. */
  confirm?: { title: string; message: string };
};

// 409 gets its own kind (distinct from a generic 4xx/5xx "server" error)
// because at least one mutation per screen tends to have a real, explained
// conflict case (e.g. "can't delete the active year") that deserves a
// specific message, not a generic failure banner.
//
// `message`, where present, is the backend's own error text (from an ERP
// `{success:false, error:{code,message}}` body — see erpError.ts) — kinds
// that can carry one prefer it over their generic i18n fallback in
// CrudScreen's resultErrorMessage(), so e.g. "can't delete: 3 school types
// still reference this award body" reaches the user verbatim instead of a
// generic "conflict" banner. Kinds with no realistic per-request backend
// text (network failure, the dev-bypass guard) don't carry one.
export type CrudResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: "forbidden"; message?: string }
  | { ok: false; kind: "validation"; errors: Array<{ field: string; message?: string; code?: string }> }
  // `code`: the backend error code, when a screen needs to tell conflicts apart (e.g. Class Terms' structure lock).
  | { ok: false; kind: "conflict"; message?: string; code?: string }
  | { ok: false; kind: "network" }
  // `status`: the HTTP status, when the service reports it — lets
  // throwIfTransient() tell a 4xx (never retried) from a 5xx. Services that
  // don't set it yet keep the old "server = retryable" behavior.
  | { ok: false; kind: "server"; message?: string; status?: number }
  // DEV-ONLY: same guard as settingsApi.ts — the local dev-auth-bypass
  // token must never reach a real endpoint.
  | { ok: false; kind: "devBypassUnavailable" };

/**
 * `customActions` covers per-entity actions beyond create/update/delete —
 * e.g. Academic Years' POST /:id/activate. Keyed by an action name the
 * screen's rowActions() choose to invoke via the `runCustom` helper
 * CrudScreen passes down.
 *
 * `queryKey` is the react-query cache key useCrudTable's list() call lives
 * under. For a module-level singleton service (Academic Years, Award
 * Bodies, School Types) it's a fixed constant; a year-scoped service
 * (Classes) is a FACTORY whose returned queryKey includes the year id, so
 * a different year's data never collides in the cache. Screens never see
 * or set this themselves — it's a service-layer concern, not a screen
 * prop, which is what keeps every screen file unchanged by this.
 */
export type CrudService<T, CreateInput, UpdateInput> = {
  queryKey: readonly unknown[];
  /**
   * Other entities' cache keys whose data a mutation here changes
   * server-side — e.g. a Subject Master create/delete changes that
   * department's backend-calculated subject_count. CrudScreen invalidates
   * these alongside queryKey on every successful mutation.
   */
  relatedQueryKeys?: ReadonlyArray<readonly unknown[]>;
  list: () => Promise<CrudResult<T[]>>;
  create: (data: CreateInput) => Promise<CrudResult<T>>;
  update: (id: string, data: UpdateInput) => Promise<CrudResult<T>>;
  remove: (id: string) => Promise<CrudResult<void>>;
  customActions?: Record<string, (id: string) => Promise<CrudResult<T>>>;
};

/**
 * Every retrofitted queryFn runs its service's CrudResult through this
 * before handing it to react-query. Only `network` and a non-4xx `server`
 * failure are genuinely worth retrying — those throw a TransientQueryError
 * so the QueryClient's retry+backoff (see queryClient.tsx) kicks in. Every
 * other failure (forbidden, devBypassUnavailable, validation, conflict, or
 * a `server` result carrying a 4xx status) is a
 * deterministic outcome no retry can fix, so it resolves normally instead
 * — the query settles immediately, and useCrudTable maps it to the same
 * TableLoadState it always has.
 */
export function throwIfTransient<T>(result: CrudResult<T>): CrudResult<T> {
  if (result.ok) return result;
  if (result.kind === "network") throw new TransientQueryError();
  // A "server" failure is only transient when it isn't a 4xx — e.g. the
  // backend's 422 VALIDATION_ERROR maps to "server" (banner message) but
  // will fail identically on every retry.
  if (result.kind === "server" && !isClientErrorStatus(result.status)) throw new TransientQueryError(result.status);
  return result;
}

/**
 * True when a query's result is the DEV_AUTH_BYPASS short-circuit (every
 * real ERP/Settings service returns `{ok:false, kind:"devBypassUnavailable"}`
 * instead of calling the real API when the local dev-bypass token is
 * active — see e.g. schoolTypesApi.ts / settingsApi.ts). Distinct from
 * "genuinely empty" (a school with no classes yet), so a caller that
 * depends on live data (the Add Student wizard's Step 1, for one) can show
 * an explicit "not available in local dev" notice instead of a misleading
 * plain empty state. Loosely typed so it also accepts SettingsResult<T>,
 * which has the identical {ok,kind} shape but isn't a CrudResult.
 */
export function isDevBypassUnavailable(result: { ok: boolean; kind?: string } | undefined): boolean {
  return !!result && result.ok === false && result.kind === "devBypassUnavailable";
}

/**
 * Everything DataTable and CardGrid have in common — both are just a
 * presentation of the same useCrudTable state, wrapped in the same
 * SetupToolbar/SetupPagination. Each extends this with only its own
 * display-specific prop (`columns` or `card`).
 */
export type SetupListBaseProps<T> = {
  rows: T[];
  getRowId: (row: T) => string;
  rowActions?: (row: T) => RowAction<T>[];

  searchValue: string;
  onSearchChange: (value: string) => void;
  searchPlaceholder: string;

  filters?: Array<{ def: FilterDef; value: string; onChange: (value: string) => void }>;

  onAddNew?: () => void;
  addNewLabel?: string;
  exportConfig?: ExportConfig<T>;
  /** Extra toolbar buttons beyond Export/Add New — e.g. Students' "More" bulk-actions menu. Rendered between them. */
  extraActions?: ReactNode;

  isLoading: boolean;
  errorMessage: string | null;
  onRetry?: () => void;
  emptyMessage: string;

  page: number;
  totalPages: number;
  onPreviousPage: () => void;
  onNextPage: () => void;
};
