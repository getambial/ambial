import { describe, expect, it } from "vitest";
import { createChartOfAccounts } from "../ledger/index.ts";
import { createTaxSchedule } from "../tax/index.ts";
import {
  type CountryPack,
  CountryPackValidationError,
  createCountryPackRegistry,
} from "./index.ts";

function makePack(overrides: Partial<CountryPack> = {}): CountryPack {
  const code = overrides.countryCode ?? "GB";
  const prefix = code.toLowerCase();
  return {
    countryCode: code,
    name: "United Kingdom",
    defaultCurrency: "GBP",
    defaultLocale: "en-GB",
    defaultFiscalYearEnd: { month: 3, day: 31 },
    taxSystem: "vat",
    entityTypes: [
      {
        id: "ltd",
        label: "Limited company",
        defaultChartOfAccounts: () =>
          createChartOfAccounts([
            { id: "bank", code: "1000", name: "Bank", type: "asset", currency: "GBP" },
          ]),
        capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
      },
    ],
    taxSchedule: createTaxSchedule([
      { id: "std", code: "STD20", name: "Standard", percentage: "20", treatment: "standard" },
    ]),
    fields: [
      {
        id: "postcode",
        scope: "party-address",
        label: "Postcode",
        normalize: (v) => v.trim().toUpperCase(),
        validate: (v) => ({ valid: true, normalized: v.trim().toUpperCase() }),
      },
      {
        id: "company-number",
        scope: "company",
        label: "Company number",
        normalize: (v) => v.trim().toUpperCase(),
        validate: (v) => ({ valid: true, normalized: v.trim().toUpperCase() }),
      },
    ],
    modules: [`${prefix}:vat-return`],
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CountryPackValidationError);
    expect((error as CountryPackValidationError).code).toBe(code);
    return;
  }
  throw new Error(`Expected CountryPackValidationError(${code})`);
}

describe("createCountryPackRegistry", () => {
  it("indexes country packs deterministically and filters fields by scope", () => {
    const nl = makePack({ countryCode: "NL", name: "Netherlands", defaultCurrency: "EUR" });
    const gb = makePack({ countryCode: "GB" });
    const registry = createCountryPackRegistry([nl, gb]);

    expect(registry.packs.map((p) => p.countryCode)).toEqual(["GB", "NL"]);
    expect(registry.has("GB")).toBe(true);
    expect(registry.has("US")).toBe(false);
    expect(registry.get("NL")?.defaultCurrency).toBe("EUR");
    expect(registry.getFields("GB").map((f) => f.id)).toEqual(["postcode", "company-number"]);
    expect(registry.getFields("GB", "party-address").map((f) => f.id)).toEqual(["postcode"]);
    expect(registry.getFields("US")).toEqual([]);
  });

  it("rejects invalid country codes, duplicates, invalid fiscal dates, empty entity types, and invalid fields", () => {
    expectCode(
      () => createCountryPackRegistry([makePack({ countryCode: "uk" })]),
      "invalid-country-code",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({ countryCode: "GB" }),
          makePack({ countryCode: "GB" }),
        ]),
      "duplicate-country-code",
    );
    expectCode(
      () => createCountryPackRegistry([makePack({ defaultCurrency: "ZZZ" as never })]),
      "invalid-currency",
    );
    expectCode(
      () => createCountryPackRegistry([makePack({ defaultFiscalYearEnd: { month: 2, day: 30 } })]),
      "invalid-fiscal-year-end",
    );
    expectCode(
      () => createCountryPackRegistry([makePack({ entityTypes: [] })]),
      "empty-entity-types",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            fields: [
              {
                id: "dup",
                scope: "company",
                label: "A",
                normalize: (v) => v,
                validate: (v) => ({ valid: true, normalized: v }),
              },
              {
                id: "dup",
                scope: "company",
                label: "B",
                normalize: (v) => v,
                validate: (v) => ({ valid: true, normalized: v }),
              },
            ],
          }),
        ]),
      "duplicate-field-id",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            fields: [
              {
                id: "bad-scope",
                scope: "invoice" as never,
                label: "Bad",
                normalize: (v) => v,
                validate: (v) => ({ valid: true, normalized: v }),
              },
            ],
          }),
        ]),
      "invalid-field-scope",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            entityTypes: [
              {
                id: "ltd",
                label: "A",
                defaultChartOfAccounts: () => createChartOfAccounts([]),
                capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
              },
              {
                id: "ltd",
                label: "B",
                defaultChartOfAccounts: () => createChartOfAccounts([]),
                capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
              },
            ],
          }),
        ]),
      "duplicate-entity-type-id",
    );
    expectCode(
      () => createCountryPackRegistry([makePack({ taxSystem: "gst" as never })]),
      "invalid-tax-system",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            entityTypes: [
              {
                id: "ltd",
                label: "A",
                defaultChartOfAccounts: () => createChartOfAccounts([]),
                capabilities: { directorLoan: true, dividends: "yes" as never, ownerEquity: false },
              },
            ],
          }),
        ]),
      "invalid-entity-capabilities",
    );
    // Rejects wrong country namespace, malformed format, and duplicates across pack & entity modules.
    expectCode(
      () =>
        createCountryPackRegistry([makePack({ countryCode: "NL", modules: ["gb:vat-return"] })]),
      "invalid-module-id",
    );
    expectCode(
      () => createCountryPackRegistry([makePack({ modules: ["gb:Bad_Id"] })]),
      "invalid-module-id",
    );
    expectCode(
      () => createCountryPackRegistry([makePack({ modules: ["gb:vat-return", "gb:vat-return"] })]),
      "duplicate-module-id",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            modules: ["gb:vat-return"],
            entityTypes: [
              {
                id: "ltd",
                label: "Ltd",
                defaultChartOfAccounts: () => createChartOfAccounts([]),
                capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
                modules: ["gb:vat-return"],
              },
            ],
          }),
        ]),
      "duplicate-module-id",
    );
    expectCode(
      () => createCountryPackRegistry([makePack({ name: "   " })]),
      "invalid-country-pack",
    );
    expectCode(
      () => createCountryPackRegistry([makePack({ defaultLocale: "" })]),
      "invalid-country-pack",
    );
    expectCode(() => createCountryPackRegistry([null as never]), "invalid-country-pack");
    expectCode(
      () => createCountryPackRegistry([makePack({ fields: undefined as never })]),
      "invalid-country-pack",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            entityTypes: [
              {
                id: "Bad_Id",
                label: "Bad",
                defaultChartOfAccounts: () => createChartOfAccounts([]),
                capabilities: { directorLoan: false, dividends: false, ownerEquity: false },
              },
            ],
          }),
        ]),
      "invalid-country-pack",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            entityTypes: [
              {
                id: "ltd",
                label: "Bad FYE",
                defaultChartOfAccounts: () => createChartOfAccounts([]),
                defaultFiscalYearEnd: { month: 2, day: 30 },
                capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
              },
            ],
          }),
        ]),
      "invalid-fiscal-year-end",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            fields: [
              {
                id: "bad-fn",
                scope: "company",
                label: "Bad",
                normalize: null as never,
                validate: null as never,
              },
            ],
          }),
        ]),
      "invalid-country-pack",
    );
    expectCode(
      () =>
        createCountryPackRegistry([
          makePack({
            fields: [
              {
                id: "bad-max",
                scope: "company",
                label: "Bad",
                maxLength: 0,
                normalize: (v) => v,
                validate: (v) => ({ valid: true, normalized: v }),
              },
            ],
          }),
        ]),
      "invalid-country-pack",
    );
  });

  it("snapshots and freezes registered packs so post-registration mutations cannot corrupt the registry", () => {
    const mutableFields = [
      {
        id: "postcode",
        scope: "party-address" as const,
        label: "Postcode",
        normalize: (v: string) => v.trim().toUpperCase(),
        validate: (v: string) => ({ valid: true as const, normalized: v.trim().toUpperCase() }),
      },
    ];
    const mutablePackModules = ["gb:vat-return"];
    const mutableEntityModules = ["gb:ct600"];
    const mutableCapabilities = { directorLoan: true, dividends: true, ownerEquity: false };
    const pack = makePack({
      fields: mutableFields,
      modules: mutablePackModules,
      entityTypes: [
        {
          id: "ltd",
          label: "Limited company",
          defaultChartOfAccounts: () => createChartOfAccounts([]),
          capabilities: mutableCapabilities,
          modules: mutableEntityModules,
        },
      ],
    });
    const registry = createCountryPackRegistry([pack]);
    mutableFields.push({
      id: "injected",
      scope: "party-address" as const,
      label: "Injected",
      normalize: (v: string) => v,
      validate: (v: string) => ({ valid: true as const, normalized: v }),
    });
    mutablePackModules.push("gb:injected");
    mutableEntityModules.push("gb:entity-injected");
    mutableCapabilities.directorLoan = false;
    mutableCapabilities.ownerEquity = true;

    const storedPack = registry.get("GB");
    const storedEntity = storedPack?.entityTypes[0];
    expect(registry.getFields("GB").map((f) => f.id)).toEqual(["postcode"]);
    expect(Object.isFrozen(registry.getFields("GB"))).toBe(true);
    expect(registry.getModules("GB", "ltd")).toEqual(["gb:vat-return", "gb:ct600"]);
    expect(storedEntity?.capabilities).toEqual({
      directorLoan: true,
      dividends: true,
      ownerEquity: false,
    });
    expect(Object.isFrozen(storedPack?.modules)).toBe(true);
    expect(Object.isFrozen(storedEntity?.capabilities)).toBe(true);
    expect(Object.isFrozen(storedEntity?.modules)).toBe(true);
  });

  it("resolves country-scoped and entity-scoped modules independently across countries", () => {
    const nl = makePack({
      countryCode: "NL",
      name: "Netherlands",
      defaultCurrency: "EUR",
      modules: ["nl:btw-return", "nl:kor"],
      entityTypes: [
        {
          id: "nl-bv",
          label: "BV",
          defaultChartOfAccounts: () => createChartOfAccounts([]),
          capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
        },
        {
          id: "nl-eenmanszaak",
          label: "Eenmanszaak",
          defaultChartOfAccounts: () => createChartOfAccounts([]),
          capabilities: { directorLoan: false, dividends: false, ownerEquity: true },
          modules: ["nl:urencriterium"],
        },
      ],
    });
    const gb = makePack({ countryCode: "GB", modules: ["gb:vat-return"] });
    const registry = createCountryPackRegistry([nl, gb]);

    expect(registry.getModules("NL")).toEqual(["nl:btw-return", "nl:kor"]);
    expect(registry.getModules("NL", "nl-bv")).toEqual(["nl:btw-return", "nl:kor"]);
    expect(registry.getModules("NL", "nl-eenmanszaak")).toEqual([
      "nl:btw-return",
      "nl:kor",
      "nl:urencriterium",
    ]);
    expect(registry.hasModule("NL", "nl:urencriterium", "nl-eenmanszaak")).toBe(true);
    expect(registry.hasModule("NL", "nl:urencriterium", "nl-bv")).toBe(false);
    expect(registry.hasModule("GB", "nl:kor")).toBe(false);
    expect(registry.hasModule("GB", "gb:vat-return")).toBe(true);
    expect(registry.getModules("US")).toEqual([]);
  });

  it("resolves and freezes entity-specific defaultFiscalYearEnd with fallback to pack default", () => {
    const mutableFye = { month: 4, day: 5 };
    const registry = createCountryPackRegistry([
      makePack({
        countryCode: "GB",
        defaultFiscalYearEnd: { month: 3, day: 31 },
        entityTypes: [
          {
            id: "uk-ltd",
            label: "Ltd",
            defaultChartOfAccounts: () => createChartOfAccounts([]),
            capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
          },
          {
            id: "uk-sole-trader",
            label: "Sole trader",
            defaultChartOfAccounts: () => createChartOfAccounts([]),
            defaultFiscalYearEnd: mutableFye,
            capabilities: { directorLoan: false, dividends: false, ownerEquity: true },
          },
        ],
      }),
    ]);
    mutableFye.month = 12;
    mutableFye.day = 31;

    expect(registry.getDefaultFiscalYearEnd("GB")).toEqual({ month: 3, day: 31 });
    expect(registry.getDefaultFiscalYearEnd("GB", "uk-ltd")).toEqual({ month: 3, day: 31 });
    expect(registry.getDefaultFiscalYearEnd("GB", "uk-sole-trader")).toEqual({ month: 4, day: 5 });
    expect(Object.isFrozen(registry.getDefaultFiscalYearEnd("GB", "uk-sole-trader"))).toBe(true);
    expect(registry.getDefaultFiscalYearEnd("US")).toBeUndefined();
  });
});
