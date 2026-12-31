import { type CountryPack, createCountryPackRegistry } from "@ambial/core/country";
import { createTaxSchedule } from "@ambial/core/tax";
import { ukLtdChartOfAccounts } from "@ambial/countries/gb";
import { describe, expect, it } from "vitest";
import {
  companyPermissions,
  companyRoles,
  canRecordVatOn,
  getCompanyCapabilities,
  getPackDefaultCurrency,
  hasCompanyPermission,
  hasCountryModule,
  isActionAllowed,
  isActionVisible,
  isFeatureAccessible,
  isFeatureActive,
  normalizeCompanyRole,
  parsePersistedCompanyRole,
  resolvePackEntity,
} from "./company-capabilities";

const ukLtd = { countryCode: "GB", businessType: "uk-ltd" } as const;
const ukSoleTrader = { countryCode: "GB", businessType: "uk-sole-trader" } as const;

describe("getCompanyCapabilities", () => {
  it("resolves UK Ltd vs UK Sole Trader vs unconfirmed profiles accurately", () => {
    const ltd = getCompanyCapabilities({
      company: {
        businessProfile: ukLtd,
        vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      },
    });
    expect(ltd.directorLoans.create).toEqual({ status: "allowed" });
    expect(ltd.directorLoans.report).toEqual({ status: "active" });
    expect(ltd.dividends.create).toEqual({ status: "allowed" });
    expect(ltd.ownerEquity.create).toEqual({ status: "hidden", reason: "not-supported-by-entity" });
    expect(ltd.personalExpenses.create).toEqual({ status: "allowed" });
    expect(ltd.personalExpenses.view).toEqual({ status: "active" });
    expect(ltd.vat.supported).toBe(true);
    expect(ltd.vat.record).toEqual({ status: "allowed" });
    expect(ltd.vat.report).toEqual({ status: "active" });
    expect(hasCountryModule(ltd, "gb:vat-return")).toBe(true);

    const soleTrader = getCompanyCapabilities({
      company: {
        businessProfile: ukSoleTrader,
        vatSettings: { registered: false, effectiveFrom: null },
      },
    });
    expect(soleTrader.directorLoans.create).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    expect(soleTrader.directorLoans.report).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    expect(soleTrader.dividends.create).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    expect(soleTrader.ownerEquity.create).toEqual({ status: "allowed" });
    expect(soleTrader.personalExpenses.create).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    expect(soleTrader.personalExpenses.view).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    expect(soleTrader.vat.supported).toBe(true);
    expect(soleTrader.vat.record).toEqual({ status: "hidden", reason: "not-enabled" });
    expect(soleTrader.vat.report).toEqual({ status: "hidden", reason: "not-enabled" });

    // Unconfirmed profile without history hides reports and shows setup-disabled prompts for Ltd actions.
    const unconfirmed = getCompanyCapabilities({
      company: { businessProfile: null, vatSettings: { registered: false, effectiveFrom: null } },
    });
    expect(unconfirmed.directorLoans.create).toEqual({
      status: "disabled",
      reason: "profile-unconfirmed",
    });
    expect(unconfirmed.dividends.create).toEqual({
      status: "disabled",
      reason: "profile-unconfirmed",
    });
    expect(unconfirmed.directorLoans.report).toEqual({
      status: "hidden",
      reason: "profile-unconfirmed",
    });
    expect(unconfirmed.vat.supported).toBe(false);
    expect(unconfirmed.vat.report).toEqual({
      status: "hidden",
      reason: "profile-unconfirmed",
    });

    // Foreign VAT pack without a registered VAT return module keeps vat.report hidden even with history.
    const sampleChart = ukLtdChartOfAccounts;
    const nlPack: CountryPack = {
      countryCode: "NL",
      name: "Netherlands",
      defaultCurrency: "EUR",
      defaultLocale: "nl-NL",
      defaultFiscalYearEnd: { month: 12, day: 31 },
      taxSystem: "vat",
      taxSchedule: createTaxSchedule([
        {
          id: "nl-std-21",
          code: "BTW21",
          name: "Standaard tarief (21%)",
          percentage: "21",
          treatment: "standard",
        },
      ]),
      fields: [],
      entityTypes: [
        {
          id: "nl-bv",
          label: "Besloten Vennootschap (BV)",
          defaultChartOfAccounts: sampleChart,
          capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
        },
      ],
    };
    const usPack: CountryPack = {
      countryCode: "US",
      name: "United States",
      defaultCurrency: "USD",
      defaultLocale: "en-US",
      defaultFiscalYearEnd: { month: 12, day: 31 },
      taxSystem: "none",
      taxSchedule: createTaxSchedule([]),
      fields: [],
      entityTypes: [
        {
          id: "us-llc",
          label: "Limited Liability Company (LLC)",
          defaultChartOfAccounts: sampleChart,
          capabilities: { directorLoan: false, dividends: false, ownerEquity: true },
        },
      ],
    };
    const multiRegistry = createCountryPackRegistry([nlPack, usPack]);
    const nlWithHistory = getCompanyCapabilities({
      company: {
        businessProfile: { countryCode: "NL", businessType: "nl-bv" },
        vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      },
      history: { directorLoans: false, personalExpenses: false, vat: true },
      registry: multiRegistry,
    });
    expect(nlWithHistory.vat.supported).toBe(true);
    expect(nlWithHistory.vat.record).toEqual({ status: "allowed" });
    expect(nlWithHistory.vat.report).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    const usCaps = getCompanyCapabilities({
      company: {
        businessProfile: { countryCode: "US", businessType: "us-llc" },
        vatSettings: { registered: false, effectiveFrom: null },
      },
      registry: multiRegistry,
    });
    expect(usCaps.vat.supported).toBe(false);
    expect(usCaps.vat.record).toEqual({ status: "hidden", reason: "not-supported-by-entity" });
  });

  it("preserves read-only historical report access when settings are disabled or profile is unconfirmed", () => {
    const deregisteredVat = getCompanyCapabilities({
      company: {
        businessProfile: ukLtd,
        vatSettings: { registered: false, effectiveFrom: null },
      },
      history: { directorLoans: false, personalExpenses: false, vat: true },
    });
    expect(deregisteredVat.vat.record).toEqual({ status: "hidden", reason: "not-enabled" });
    expect(deregisteredVat.vat.report).toEqual({ status: "historical", reason: "not-enabled" });
    expect(isFeatureActive(deregisteredVat.vat.report)).toBe(false);
    expect(isFeatureAccessible(deregisteredVat.vat.report)).toBe(true);

    const legacyUnconfirmed = getCompanyCapabilities({
      company: { businessProfile: null },
      history: { directorLoans: true, personalExpenses: true, vat: false },
    });
    expect(legacyUnconfirmed.directorLoans.report).toEqual({
      status: "historical",
      reason: "profile-unconfirmed",
    });
    expect(legacyUnconfirmed.personalExpenses.view).toEqual({
      status: "historical",
      reason: "not-supported-by-entity",
    });
    expect(isActionAllowed(legacyUnconfirmed.directorLoans.create)).toBe(false);
    expect(isActionVisible(legacyUnconfirmed.directorLoans.create)).toBe(true);
  });

  it("enforces strict precedence: unsupported features stay hidden for viewers while active features become disabled", () => {
    const viewerOnSoleTrader = getCompanyCapabilities({
      company: {
        businessProfile: ukSoleTrader,
        vatSettings: { registered: false, effectiveFrom: null },
      },
      role: "viewer",
    });
    // Irrelevant features stay hidden (never leaking permission prompts for Ltd features on Sole Trader).
    expect(viewerOnSoleTrader.directorLoans.create).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    expect(viewerOnSoleTrader.vat.record).toEqual({ status: "hidden", reason: "not-enabled" });
    // Applicable write actions become disabled with insufficient-permission.
    expect(viewerOnSoleTrader.ownerEquity.create).toEqual({
      status: "disabled",
      reason: "insufficient-permission",
    });
    expect(viewerOnSoleTrader.settings.edit).toEqual({
      status: "disabled",
      reason: "insufficient-permission",
    });
    expect(viewerOnSoleTrader.periodLock.manage).toEqual({
      status: "disabled",
      reason: "insufficient-permission",
    });

    const accountantOnLtd = getCompanyCapabilities({
      company: { businessProfile: ukLtd, vatSettings: { registered: true, effectiveFrom: null } },
      role: "accountant",
    });
    expect(accountantOnLtd.directorLoans.create).toEqual({ status: "allowed" });
    expect(accountantOnLtd.periodLock.manage).toEqual({ status: "allowed" });
    expect(accountantOnLtd.settings.edit).toEqual({
      status: "disabled",
      reason: "insufficient-permission",
    });

    // Unknown or explicit null roles fail closed to viewer; persisted parser fails closed on undefined too.
    expect(normalizeCompanyRole(undefined)).toBe("owner");
    expect(normalizeCompanyRole(null)).toBe("viewer");
    expect(normalizeCompanyRole("unknown-role")).toBe("viewer");
    expect(parsePersistedCompanyRole(undefined)).toBe("viewer");
    expect(parsePersistedCompanyRole(null)).toBe("viewer");
    expect(parsePersistedCompanyRole("unknown-role")).toBe("viewer");
    expect(parsePersistedCompanyRole("accountant")).toBe("accountant");

    // Exhaustive role-permission matrix.
    const expectedMatrix: Record<string, readonly string[]> = {
      owner: companyPermissions,
      accountant: ["bookkeeping.write", "invoices.write", "periodLock.manage"],
      bookkeeper: ["bookkeeping.write", "invoices.write"],
      viewer: [],
    };
    for (const role of companyRoles) {
      for (const permission of companyPermissions) {
        expect(hasCompanyPermission(role, permission)).toBe(
          expectedMatrix[role]?.includes(permission) ?? false,
        );
      }
    }
  });

  it("evaluates date-specific VAT recording eligibility, malformed dates, and pack defaults accurately", () => {
    const vatLtd = {
      businessProfile: ukLtd,
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    };
    expect(canRecordVatOn(vatLtd, "2026-03-31")).toBe(false);
    expect(canRecordVatOn(vatLtd, "2026-04-01")).toBe(true);
    expect(canRecordVatOn(vatLtd, "2026-04-01", "viewer")).toBe(false);
    expect(canRecordVatOn(vatLtd, "2026-04-01", null)).toBe(false);
    // Malformed or impossible calendar dates always fail closed.
    expect(canRecordVatOn(vatLtd, "")).toBe(false);
    expect(canRecordVatOn(vatLtd, "not-a-date")).toBe(false);
    expect(canRecordVatOn(vatLtd, "2026-02-30")).toBe(false);
    expect(
      canRecordVatOn(
        {
          businessProfile: ukLtd,
          vatSettings: { registered: true, effectiveFrom: "2026-02-30" },
        },
        "2026-04-01",
      ),
    ).toBe(false);
    expect(
      canRecordVatOn(
        { businessProfile: ukLtd, vatSettings: { registered: false, effectiveFrom: null } },
        "2026-04-01",
      ),
    ).toBe(false);
    // Company without a registered VAT country pack cannot record VAT even if flag were set.
    expect(
      canRecordVatOn(
        {
          businessProfile: null,
          vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
        },
        "2026-04-01",
      ),
    ).toBe(false);

    expect(resolvePackEntity(ukLtd)?.entity.id).toBe("uk-ltd");
    expect(resolvePackEntity(ukSoleTrader)?.entity.id).toBe("uk-sole-trader");
    expect(getPackDefaultCurrency("GB")).toBe("GBP");
    expect(getPackDefaultCurrency(null)).toBe("GBP");
  });
});
