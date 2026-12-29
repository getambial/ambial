import { describe, expect, it } from "vitest";
import { createChartOfAccounts } from "../ledger/index.ts";
import { createTaxSchedule } from "../tax/index.ts";
import {
  type CountryPack,
  CountryPackValidationError,
  createCountryPackRegistry,
} from "./index.ts";

function makePack(overrides: Partial<CountryPack> = {}): CountryPack {
  return {
    countryCode: "GB",
    name: "United Kingdom",
    defaultCurrency: "GBP",
    defaultLocale: "en-GB",
    defaultFiscalYearEnd: { month: 3, day: 31 },
    entityTypes: [
      {
        id: "ltd",
        label: "Limited company",
        defaultChartOfAccounts: () =>
          createChartOfAccounts([
            { id: "bank", code: "1000", name: "Bank", type: "asset", currency: "GBP" },
          ]),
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
              { id: "ltd", label: "A", defaultChartOfAccounts: () => createChartOfAccounts([]) },
              { id: "ltd", label: "B", defaultChartOfAccounts: () => createChartOfAccounts([]) },
            ],
          }),
        ]),
      "duplicate-entity-type-id",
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
            entityTypes: [{ id: "", label: "Bad", defaultChartOfAccounts: null as never }],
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
    const pack = makePack({ fields: mutableFields });
    const registry = createCountryPackRegistry([pack]);
    mutableFields.push({
      id: "injected",
      scope: "party-address" as const,
      label: "Injected",
      normalize: (v: string) => v,
      validate: (v: string) => ({ valid: true as const, normalized: v }),
    });
    expect(registry.getFields("GB").map((f) => f.id)).toEqual(["postcode"]);
    expect(Object.isFrozen(registry.getFields("GB"))).toBe(true);
  });
});
