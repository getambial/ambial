import type { ChartOfAccounts } from "../ledger/index.ts";
import { type Currency, isCurrency } from "../money/index.ts";
import type { TaxSchedule } from "../tax/index.ts";

export const fieldScopes = ["company", "party-address", "bank-account"] as const;
export type FieldScope = (typeof fieldScopes)[number];

export type FieldValidationResult =
  | Readonly<{ valid: true; normalized: string }>
  | Readonly<{ valid: false; code: string; message: string }>;

/**
 * Pure, data-only descriptor for a country-specific form field.
 * Contains no UI framework or schema library dependencies.
 */
export type FieldSpec = Readonly<{
  id: string;
  scope: FieldScope;
  label: string;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  /** Maximum length of the normalized field value (UI inputs accepting formatted spacing may allow longer raw input). */
  maxLength?: number;
  normalize(raw: string): string;
  validate(raw: string): FieldValidationResult;
}>;

export type CountryEntityType = Readonly<{
  id: string;
  label: string;
  defaultChartOfAccounts(): ChartOfAccounts;
}>;

export type FiscalYearEnd = Readonly<{
  /** Calendar month (1-12). */
  month: number;
  /** Calendar day of month (1-31). */
  day: number;
}>;

export type CountryPack = Readonly<{
  /** ISO 3166-1 alpha-2 uppercase country code (e.g. "GB", "NL", "DE", "US"). */
  countryCode: string;
  name: string;
  defaultCurrency: Currency;
  defaultLocale: string;
  defaultFiscalYearEnd: FiscalYearEnd;
  entityTypes: readonly CountryEntityType[];
  taxSchedule: TaxSchedule;
  fields: readonly FieldSpec[];
}>;

export type CountryPackValidationCode =
  | "invalid-country-pack"
  | "invalid-country-code"
  | "duplicate-country-code"
  | "invalid-currency"
  | "invalid-fiscal-year-end"
  | "empty-entity-types"
  | "duplicate-entity-type-id"
  | "duplicate-field-id"
  | "invalid-field-scope";

export class CountryPackValidationError extends Error {
  constructor(
    public readonly code: CountryPackValidationCode,
    message: string,
  ) {
    super(message);
    this.name = "CountryPackValidationError";
  }
}

export type CountryPackRegistry = Readonly<{
  packs: readonly CountryPack[];
  get(countryCode: string): CountryPack | undefined;
  has(countryCode: string): boolean;
  getFields(countryCode: string, scope?: FieldScope): readonly FieldSpec[];
}>;

const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isFieldScope(value: unknown): value is FieldScope {
  return typeof value === "string" && (fieldScopes as readonly string[]).includes(value);
}

function validateFiscalYearEnd(value: FiscalYearEnd, countryCode: string): void {
  if (
    !value ||
    !Number.isInteger(value.month) ||
    !Number.isInteger(value.day) ||
    value.month < 1 ||
    value.month > 12
  ) {
    throw new CountryPackValidationError(
      "invalid-fiscal-year-end",
      `Invalid default fiscal year end for ${countryCode}`,
    );
  }
  const maxDay = DAYS_IN_MONTH[value.month] ?? 0;
  if (value.day < 1 || value.day > maxDay) {
    throw new CountryPackValidationError(
      "invalid-fiscal-year-end",
      `Invalid default fiscal year end day ${value.day} for month ${value.month} on ${countryCode}`,
    );
  }
}

/**
 * Validates and indexes a set of country packs by ISO 3166-1 alpha-2 country code.
 */
export function createCountryPackRegistry(packs: readonly CountryPack[]): CountryPackRegistry {
  if (!Array.isArray(packs)) {
    throw new CountryPackValidationError(
      "invalid-country-pack",
      "Country packs must be provided as an array",
    );
  }
  const byCode = new Map<string, CountryPack>();

  for (const pack of packs) {
    if (typeof pack !== "object" || pack === null) {
      throw new CountryPackValidationError(
        "invalid-country-pack",
        "Country pack entry must be an object",
      );
    }
    if (typeof pack.countryCode !== "string" || !/^[A-Z]{2}$/.test(pack.countryCode)) {
      throw new CountryPackValidationError(
        "invalid-country-code",
        `Country code must be an uppercase ISO 3166-1 alpha-2 code: ${String(pack.countryCode)}`,
      );
    }
    if (byCode.has(pack.countryCode)) {
      throw new CountryPackValidationError(
        "duplicate-country-code",
        `Duplicate country pack for ${pack.countryCode}`,
      );
    }
    const name = typeof pack.name === "string" ? pack.name.trim() : "";
    const defaultLocale = typeof pack.defaultLocale === "string" ? pack.defaultLocale.trim() : "";
    if (!name || !defaultLocale) {
      throw new CountryPackValidationError(
        "invalid-country-pack",
        `Country pack ${pack.countryCode} must define non-empty name and defaultLocale`,
      );
    }
    if (!isCurrency(pack.defaultCurrency)) {
      throw new CountryPackValidationError(
        "invalid-currency",
        `Invalid default currency for ${pack.countryCode}: ${String(pack.defaultCurrency)}`,
      );
    }
    validateFiscalYearEnd(pack.defaultFiscalYearEnd, pack.countryCode);
    if (
      typeof pack.taxSchedule !== "object" ||
      pack.taxSchedule === null ||
      !Array.isArray(pack.taxSchedule.rates)
    ) {
      throw new CountryPackValidationError(
        "invalid-country-pack",
        `Country pack ${pack.countryCode} must provide a valid taxSchedule`,
      );
    }
    if (!Array.isArray(pack.entityTypes) || pack.entityTypes.length === 0) {
      throw new CountryPackValidationError(
        "empty-entity-types",
        `Country pack ${pack.countryCode} must define at least one entity type`,
      );
    }
    const entityIds = new Set<string>();
    const frozenEntities: CountryEntityType[] = [];
    for (const entity of pack.entityTypes) {
      if (typeof entity !== "object" || entity === null) {
        throw new CountryPackValidationError(
          "invalid-country-pack",
          `Entity type on ${pack.countryCode} must be an object`,
        );
      }
      const entityId = typeof entity.id === "string" ? entity.id.trim() : "";
      const entityLabel = typeof entity.label === "string" ? entity.label.trim() : "";
      if (!entityId || !entityLabel || typeof entity.defaultChartOfAccounts !== "function") {
        throw new CountryPackValidationError(
          "invalid-country-pack",
          `Entity type on ${pack.countryCode} must define id, label, and defaultChartOfAccounts`,
        );
      }
      if (entityIds.has(entityId)) {
        throw new CountryPackValidationError(
          "duplicate-entity-type-id",
          `Duplicate entity type id ${entityId} on ${pack.countryCode}`,
        );
      }
      entityIds.add(entityId);
      frozenEntities.push(
        Object.freeze({
          id: entityId,
          label: entityLabel,
          defaultChartOfAccounts: entity.defaultChartOfAccounts,
        }),
      );
    }
    if (!Array.isArray(pack.fields)) {
      throw new CountryPackValidationError(
        "invalid-country-pack",
        `Country pack ${pack.countryCode} must define fields as an array`,
      );
    }
    const fieldIds = new Set<string>();
    const frozenFields: FieldSpec[] = [];
    for (const field of pack.fields) {
      if (typeof field !== "object" || field === null) {
        throw new CountryPackValidationError(
          "invalid-country-pack",
          `Field spec on ${pack.countryCode} must be an object`,
        );
      }
      if (!isFieldScope(field.scope)) {
        throw new CountryPackValidationError(
          "invalid-field-scope",
          `Invalid field scope on ${pack.countryCode}.${String(field.id)}: ${String(field.scope)}`,
        );
      }
      const fieldId = typeof field.id === "string" ? field.id.trim() : "";
      const fieldLabel = typeof field.label === "string" ? field.label.trim() : "";
      if (
        !fieldId ||
        !fieldLabel ||
        typeof field.normalize !== "function" ||
        typeof field.validate !== "function"
      ) {
        throw new CountryPackValidationError(
          "invalid-country-pack",
          `Field spec on ${pack.countryCode} must define id, label, normalize, and validate`,
        );
      }
      if (
        field.maxLength !== undefined &&
        (!Number.isSafeInteger(field.maxLength) || field.maxLength <= 0)
      ) {
        throw new CountryPackValidationError(
          "invalid-country-pack",
          `Field maxLength on ${pack.countryCode}.${fieldId} must be a positive integer`,
        );
      }
      if (fieldIds.has(fieldId)) {
        throw new CountryPackValidationError(
          "duplicate-field-id",
          `Duplicate field id ${fieldId} on ${pack.countryCode}`,
        );
      }
      fieldIds.add(fieldId);
      frozenFields.push(Object.freeze({ ...field, id: fieldId, label: fieldLabel }));
    }

    const frozenPack: CountryPack = Object.freeze({
      countryCode: pack.countryCode,
      name,
      defaultCurrency: pack.defaultCurrency,
      defaultLocale,
      defaultFiscalYearEnd: Object.freeze({
        month: pack.defaultFiscalYearEnd.month,
        day: pack.defaultFiscalYearEnd.day,
      }),
      entityTypes: Object.freeze(frozenEntities),
      taxSchedule: pack.taxSchedule,
      fields: Object.freeze(frozenFields),
    });
    byCode.set(pack.countryCode, frozenPack);
  }

  const sorted = Object.freeze(
    [...byCode.values()].sort((a, b) => compareAscii(a.countryCode, b.countryCode)),
  );

  return Object.freeze({
    packs: sorted,
    get(countryCode: string) {
      return byCode.get(countryCode);
    },
    has(countryCode: string) {
      return byCode.has(countryCode);
    },
    getFields(countryCode: string, scope?: FieldScope) {
      const pack = byCode.get(countryCode);
      if (!pack) return Object.freeze([]);
      if (scope === undefined) return pack.fields;
      return Object.freeze(pack.fields.filter((field) => field.scope === scope));
    },
  });
}
