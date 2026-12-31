import type { CountryEntityType, CountryPack, CountryPackRegistry } from "@ambial/core/country";
import type { Currency } from "@ambial/core/money";
import type { BusinessProfile } from "./business-profile";
import { countryPackRegistry } from "./country-packs";
import type { VatSettings } from "./vat";

export const companyRoles = ["owner", "accountant", "bookkeeper", "viewer"] as const;
export type CompanyRole = (typeof companyRoles)[number];

export const companyPermissions = [
  "bookkeeping.write",
  "invoices.write",
  "settings.manage",
  "periodLock.manage",
  "members.manage",
] as const;
export type CompanyPermission = (typeof companyPermissions)[number];

const ROLE_PERMISSIONS: Readonly<Record<CompanyRole, ReadonlySet<CompanyPermission>>> =
  Object.freeze({
    owner: new Set<CompanyPermission>(companyPermissions),
    accountant: new Set<CompanyPermission>([
      "bookkeeping.write",
      "invoices.write",
      "periodLock.manage",
    ]),
    bookkeeper: new Set<CompanyPermission>(["bookkeeping.write", "invoices.write"]),
    viewer: new Set<CompanyPermission>(),
  });

/**
 * Normalises a role value for UI or legacy callers that may omit `role`.
 * Explicit `null` or unknown strings fail closed to `"viewer"`; `undefined` defaults to `"owner"`.
 */
export function normalizeCompanyRole(raw: string | null | undefined): CompanyRole {
  if (raw === undefined) return "owner";
  if (raw !== null && (companyRoles as readonly string[]).includes(raw)) return raw as CompanyRole;
  return "viewer";
}

/**
 * Authoritative parser for persisted `company_member.role` values on the server.
 * Always fails closed to `"viewer"` when missing or unknown.
 */
export function parsePersistedCompanyRole(raw: string | null | undefined): CompanyRole {
  if (typeof raw === "string" && (companyRoles as readonly string[]).includes(raw)) {
    return raw as CompanyRole;
  }
  return "viewer";
}

export function hasCompanyPermission(role: CompanyRole, permission: CompanyPermission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export type CapabilityReason =
  | "not-supported-by-entity"
  | "not-enabled"
  | "profile-unconfirmed"
  | "insufficient-permission";

/**
 * Availability state for a user-triggered write action:
 * - `"allowed"`: visible and permitted.
 * - `"disabled"`: visible but blocked for an explainable reason (e.g. role permission or profile setup).
 * - `"hidden"`: feature does not apply or is not enabled; omit from UI and reject on server.
 */
export type ActionState =
  | Readonly<{ status: "allowed" }>
  | Readonly<{ status: "disabled"; reason: CapabilityReason }>
  | Readonly<{ status: "hidden"; reason: CapabilityReason }>;

/**
 * Availability state for a feature view or report:
 * - `"active"`: normally visible and usable.
 * - `"historical"`: read-only access to existing booked records after configuration changed.
 * - `"disabled"`: visible but unavailable for an explainable reason.
 * - `"hidden"`: not applicable and no booked history; omit from navigation and return 404 on direct URL.
 */
export type FeatureState =
  | Readonly<{ status: "active" }>
  | Readonly<{ status: "historical"; reason: CapabilityReason }>
  | Readonly<{ status: "disabled"; reason: CapabilityReason }>
  | Readonly<{ status: "hidden"; reason: CapabilityReason }>;

export type HistoricalSignals = Readonly<{
  directorLoans: boolean;
  personalExpenses: boolean;
  vat: boolean;
}>;

export const EMPTY_HISTORICAL_SIGNALS: HistoricalSignals = Object.freeze({
  directorLoans: false,
  personalExpenses: false,
  vat: false,
});

export type CompanyCapabilitySubject = Readonly<{
  businessProfile?: BusinessProfile | null;
  vatSettings?: VatSettings | null;
}>;

/** Registered country-pack module IDs that back the dedicated VAT return report. */
const VAT_RETURN_MODULES: ReadonlySet<string> = new Set(["gb:vat-return"]);

export type ResolvedPackEntity = Readonly<{
  pack: CountryPack;
  entity: CountryEntityType;
}>;

/**
 * Resolves a company's persisted business profile to its `@ambial/countries` pack and entity definition.
 */
export function resolvePackEntity(
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): ResolvedPackEntity | null {
  if (!profile) return null;
  const pack = registry.get(profile.countryCode.trim().toUpperCase());
  if (!pack) return null;
  const entity = pack.entityTypes.find((item) => item.id === profile.businessType);
  if (!entity) return null;
  return { pack, entity };
}

/**
 * Resolves the default reporting currency from a company's country pack (falls back to `"GBP"`).
 */
export function getPackDefaultCurrency(
  countryCode: string | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): Currency {
  if (!countryCode) return "GBP";
  return registry.get(countryCode.trim().toUpperCase())?.defaultCurrency ?? "GBP";
}

export type CompanyCapabilities = Readonly<{
  role: CompanyRole;
  /** Country- and entity-scoped module IDs declared by the resolved country pack (e.g. "gb:vat-return"). */
  modules: readonly string[];
  directorLoans: Readonly<{
    create: ActionState;
    report: FeatureState;
  }>;
  dividends: Readonly<{
    create: ActionState;
  }>;
  ownerEquity: Readonly<{
    create: ActionState;
  }>;
  personalExpenses: Readonly<{
    create: ActionState;
    view: FeatureState;
  }>;
  vat: Readonly<{
    /** True when the company's country pack uses a VAT tax system (controls Settings toggle). */
    supported: boolean;
    /** Company-level VAT recording availability; date-specific checks also call `canRecordVatOn`. */
    record: ActionState;
    /** Dedicated VAT return report access (`active` | `historical` | `hidden`). */
    report: FeatureState;
  }>;
  settings: Readonly<{
    edit: ActionState;
  }>;
  periodLock: Readonly<{
    manage: ActionState;
  }>;
}>;

type CompanySupport = "supported" | "unconfirmed" | "unsupported" | "disabled-setting";

/**
 * Combines company feature support (Axis A) with actor role permission (Axis B).
 * Company support always takes precedence so irrelevant/disabled features remain `"hidden"`
 * rather than leaking permission prompts for features that do not apply to the company.
 */
function resolveAction(support: CompanySupport, permitted: boolean): ActionState {
  if (support === "unsupported") {
    return Object.freeze({ status: "hidden", reason: "not-supported-by-entity" });
  }
  if (support === "disabled-setting") {
    return Object.freeze({ status: "hidden", reason: "not-enabled" });
  }
  if (support === "unconfirmed") {
    return Object.freeze({ status: "disabled", reason: "profile-unconfirmed" });
  }
  if (!permitted) {
    return Object.freeze({ status: "disabled", reason: "insufficient-permission" });
  }
  return Object.freeze({ status: "allowed" });
}

function resolveFeature(support: CompanySupport, hasHistory: boolean): FeatureState {
  if (support === "supported") {
    return Object.freeze({ status: "active" });
  }
  const reason: CapabilityReason =
    support === "disabled-setting"
      ? "not-enabled"
      : support === "unconfirmed"
        ? "profile-unconfirmed"
        : "not-supported-by-entity";
  if (hasHistory) {
    return Object.freeze({ status: "historical", reason });
  }
  return Object.freeze({ status: "hidden", reason });
}

/**
 * Single pure capability resolver shared across UI components, route guards, and server write paths.
 */
export function getCompanyCapabilities({
  company,
  role = "owner",
  history = EMPTY_HISTORICAL_SIGNALS,
  registry = countryPackRegistry,
}: {
  company: CompanyCapabilitySubject;
  role?: CompanyRole | string | null;
  history?: HistoricalSignals;
  registry?: CountryPackRegistry;
}): CompanyCapabilities {
  const normalizedRole = normalizeCompanyRole(role);
  const resolved = resolvePackEntity(company.businessProfile, registry);
  const pack =
    resolved?.pack ??
    (company.businessProfile?.countryCode
      ? registry.get(company.businessProfile.countryCode.trim().toUpperCase())
      : undefined);
  const entity = resolved?.entity ?? null;
  const modules = pack ? registry.getModules(pack.countryCode, entity?.id) : [];

  const hasProfile = Boolean(company.businessProfile);
  const canWriteBooks = hasCompanyPermission(normalizedRole, "bookkeeping.write");
  const canManageSettings = hasCompanyPermission(normalizedRole, "settings.manage");
  const canManageLock = hasCompanyPermission(normalizedRole, "periodLock.manage");

  const directorLoanSupport: CompanySupport = !hasProfile
    ? "unconfirmed"
    : entity?.capabilities.directorLoan
      ? "supported"
      : "unsupported";

  const dividendSupport: CompanySupport = !hasProfile
    ? "unconfirmed"
    : entity?.capabilities.dividends
      ? "supported"
      : "unsupported";

  const ownerEquitySupport: CompanySupport = !entity
    ? "unsupported"
    : entity.capabilities.ownerEquity
      ? "supported"
      : "unsupported";

  // Personal expenses currently post to the director's loan account; sole-trader owner-capital
  // funding will flip this once its posting and reporting path lands.
  const personalExpenseSupport: CompanySupport = entity?.capabilities.directorLoan
    ? "supported"
    : "unsupported";

  const vatSupported = Boolean(entity && pack?.taxSystem === "vat");
  const vatRegistered = Boolean(company.vatSettings?.registered);
  const vatRecordSupport: CompanySupport = !vatSupported
    ? "unsupported"
    : vatRegistered
      ? "supported"
      : "disabled-setting";

  const hasVatReturnModule = modules.some((id) => VAT_RETURN_MODULES.has(id));
  const vatReportSupport: CompanySupport = !hasProfile
    ? "unconfirmed"
    : !hasVatReturnModule
      ? "unsupported"
      : vatRegistered
        ? "supported"
        : "disabled-setting";

  return Object.freeze({
    role: normalizedRole,
    modules,
    directorLoans: Object.freeze({
      create: resolveAction(directorLoanSupport, canWriteBooks),
      report: resolveFeature(directorLoanSupport, history.directorLoans),
    }),
    dividends: Object.freeze({
      create: resolveAction(dividendSupport, canWriteBooks),
    }),
    ownerEquity: Object.freeze({
      create: resolveAction(ownerEquitySupport, canWriteBooks),
    }),
    personalExpenses: Object.freeze({
      create: resolveAction(personalExpenseSupport, canWriteBooks),
      view: resolveFeature(personalExpenseSupport, history.personalExpenses),
    }),
    vat: Object.freeze({
      supported: vatSupported,
      record: resolveAction(vatRecordSupport, canWriteBooks),
      // Historical VAT return access only applies when the company's pack provides a VAT
      // return module or the company is genuinely unconfirmed (never for unresolved foreign packs).
      report: resolveFeature(vatReportSupport, history.vat && (hasVatReturnModule || !hasProfile)),
    }),
    settings: Object.freeze({
      edit: resolveAction("supported", canManageSettings),
    }),
    periodLock: Object.freeze({
      manage: resolveAction("supported", canManageLock),
    }),
  });
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoCalendarDate(value: string): boolean {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Checks whether a company may record VAT on a specific calendar date (`YYYY-MM-DD`).
 * Malformed or invalid calendar dates fail closed (`false`).
 */
export function canRecordVatOn(
  company: CompanyCapabilitySubject,
  transactionDate: string,
  role: CompanyRole | string | null = "owner",
  registry: CountryPackRegistry = countryPackRegistry,
): boolean {
  if (!isValidIsoCalendarDate(transactionDate)) return false;
  const caps = getCompanyCapabilities({ company, role, registry });
  if (caps.vat.record.status !== "allowed") return false;
  const effectiveFrom = company.vatSettings?.effectiveFrom;
  if (effectiveFrom) {
    if (!isValidIsoCalendarDate(effectiveFrom)) return false;
    if (transactionDate < effectiveFrom) return false;
  }
  return true;
}

export function isActionAllowed(state: ActionState): boolean {
  return state.status === "allowed";
}

export function isActionVisible(state: ActionState): boolean {
  return state.status !== "hidden";
}

export function isFeatureActive(state: FeatureState): boolean {
  return state.status === "active";
}

export function isFeatureAccessible(state: FeatureState): boolean {
  return state.status === "active" || state.status === "historical";
}

export function hasCountryModule(
  capabilities: Pick<CompanyCapabilities, "modules">,
  moduleId: string,
): boolean {
  return capabilities.modules.includes(moduleId);
}
