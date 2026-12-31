import type { ChartOfAccounts } from "../ledger/index.ts";
import { type Currency, isCurrency } from "../money/index.ts";
import type { TaxSchedule } from "../tax/index.ts";

export const fieldScopes = ["company", "party-address", "bank-account"] as const;
export type FieldScope = (typeof fieldScopes)[number];

export const taxSystems = ["vat", "sales-tax", "none"] as const;
export type TaxSystem = (typeof taxSystems)[number];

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

/**
 * Universal accounting structures supported by an entity type, independent of UI or user roles.
 */
export type EntityCapabilities = Readonly<{
  directorLoan: boolean;
  dividends: boolean;
  ownerEquity: boolean;
}>;

export type CountryEntityType = Readonly<{
  id: string;
  label: string;
  defaultChartOfAccounts(): ChartOfAccounts;
  /** Optional entity-specific default fiscal year end (overrides `CountryPack.defaultFiscalYearEnd`). */
  defaultFiscalYearEnd?: FiscalYearEnd;
  capabilities: EntityCapabilities;
  /** Optional entity-scoped module IDs namespaced by lowercase country code (e.g. "nl:urencriterium"). */
  modules?: readonly string[];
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
  taxSystem: TaxSystem;
  entityTypes: readonly CountryEntityType[];
  taxSchedule: TaxSchedule;
  fields: readonly FieldSpec[];
  /** Country-scoped module IDs namespaced by lowercase country code (e.g. "gb:vat-return"). */
  modules?: readonly string[];
}>;

export type CountryPackValidationCode =
  | "invalid-country-pack"
  | "invalid-country-code"
  | "duplicate-country-code"
  | "invalid-currency"
  | "invalid-fiscal-year-end"
  | "invalid-tax-system"
  | "empty-entity-types"
  | "duplicate-entity-type-id"
  | "invalid-entity-capabilities"
  | "invalid-module-id"
  | "duplicate-module-id"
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
  getDefaultFiscalYearEnd(countryCode: string, entityTypeId?: string): FiscalYearEnd | undefined;
  getModules(countryCode: string, entityTypeId?: string): readonly string[];
  hasModule(countryCode: string, moduleId: string, entityTypeId?: string): boolean;
}>;

const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const ENTITY_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODULE_ID_RE = /^[a-z]{2}:[a-z0-9]+(?:-[a-z0-9]+)*$/;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isFieldScope(value: unknown): value is FieldScope {
  return typeof value === "string" && (fieldScopes as readonly string[]).includes(value);
}

function isTaxSystem(value: unknown): value is TaxSystem {
  return typeof value === "string" && (taxSystems as readonly string[]).includes(value);
}

function validateModules(
  raw: readonly string[] | undefined,
  countryCode: string,
  ownerLabel: string,
): readonly string[] {
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw)) {
    throw new CountryPackValidationError(
      "invalid-module-id",
      `Modules on ${ownerLabel} must be an array of strings`,
    );
  }
  const expectedPrefix = `${countryCode.toLowerCase()}:`;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !MODULE_ID_RE.test(item) || !item.startsWith(expectedPrefix)) {
      throw new CountryPackValidationError(
        "invalid-module-id",
        `Module id on ${ownerLabel} must start with "${expectedPrefix}" and use lowercase kebab-case: ${String(item)}`,
      );
    }
    if (seen.has(item)) {
      throw new CountryPackValidationError(
        "duplicate-module-id",
        `Duplicate module id "${item}" on ${ownerLabel}`,
      );
    }
    seen.add(item);
    normalized.push(item);
  }
  return Object.freeze(normalized);
}

function validateEntityCapabilities(
  value: EntityCapabilities,
  ownerLabel: string,
): EntityCapabilities {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.directorLoan !== "boolean" ||
    typeof value.dividends !== "boolean" ||
    typeof value.ownerEquity !== "boolean"
  ) {
    throw new CountryPackValidationError(
      "invalid-entity-capabilities",
      `Entity type ${ownerLabel} must declare boolean directorLoan, dividends, and ownerEquity capabilities`,
    );
  }
  return Object.freeze({
    directorLoan: value.directorLoan,
    dividends: value.dividends,
    ownerEquity: value.ownerEquity,
  });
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
    if (!isTaxSystem(pack.taxSystem)) {
      throw new CountryPackValidationError(
        "invalid-tax-system",
        `Invalid taxSystem for ${pack.countryCode}: ${String(pack.taxSystem)}`,
      );
    }
    const frozenPackModules = validateModules(pack.modules, pack.countryCode, pack.countryCode);
    const packModuleSet = new Set(frozenPackModules);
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
      if (
        !entityId ||
        !ENTITY_ID_RE.test(entityId) ||
        !entityLabel ||
        typeof entity.defaultChartOfAccounts !== "function"
      ) {
        throw new CountryPackValidationError(
          "invalid-country-pack",
          `Entity type on ${pack.countryCode} must define lowercase kebab-case id, label, and defaultChartOfAccounts`,
        );
      }
      if (entityIds.has(entityId)) {
        throw new CountryPackValidationError(
          "duplicate-entity-type-id",
          `Duplicate entity type id ${entityId} on ${pack.countryCode}`,
        );
      }
      entityIds.add(entityId);
      const ownerLabel = `${pack.countryCode}.${entityId}`;
      let frozenEntityFye: FiscalYearEnd | undefined;
      if (entity.defaultFiscalYearEnd !== undefined) {
        validateFiscalYearEnd(entity.defaultFiscalYearEnd, ownerLabel);
        frozenEntityFye = Object.freeze({
          month: entity.defaultFiscalYearEnd.month,
          day: entity.defaultFiscalYearEnd.day,
        });
      }
      const frozenCapabilities = validateEntityCapabilities(entity.capabilities, ownerLabel);
      const frozenEntityModules = validateModules(entity.modules, pack.countryCode, ownerLabel);
      for (const mod of frozenEntityModules) {
        if (packModuleSet.has(mod)) {
          throw new CountryPackValidationError(
            "duplicate-module-id",
            `Module id "${mod}" on ${ownerLabel} is already declared at the country pack level`,
          );
        }
      }
      frozenEntities.push(
        Object.freeze({
          id: entityId,
          label: entityLabel,
          defaultChartOfAccounts: entity.defaultChartOfAccounts,
          ...(frozenEntityFye ? { defaultFiscalYearEnd: frozenEntityFye } : {}),
          capabilities: frozenCapabilities,
          modules: frozenEntityModules,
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
      taxSystem: pack.taxSystem,
      entityTypes: Object.freeze(frozenEntities),
      taxSchedule: pack.taxSchedule,
      fields: Object.freeze(frozenFields),
      modules: frozenPackModules,
    });
    byCode.set(pack.countryCode, frozenPack);
  }

  const sorted = Object.freeze(
    [...byCode.values()].sort((a, b) => compareAscii(a.countryCode, b.countryCode)),
  );

  function getModules(countryCode: string, entityTypeId?: string): readonly string[] {
    const pack = byCode.get(countryCode);
    if (!pack) return Object.freeze([]);
    const packModules = pack.modules ?? [];
    if (!entityTypeId) return Object.freeze([...packModules]);
    const entity = pack.entityTypes.find((item) => item.id === entityTypeId);
    const entityModules = entity?.modules ?? [];
    return Object.freeze([...packModules, ...entityModules]);
  }

  function getDefaultFiscalYearEnd(
    countryCode: string,
    entityTypeId?: string,
  ): FiscalYearEnd | undefined {
    const pack = byCode.get(countryCode);
    if (!pack) return undefined;
    if (entityTypeId) {
      const entity = pack.entityTypes.find((item) => item.id === entityTypeId);
      if (entity?.defaultFiscalYearEnd) return entity.defaultFiscalYearEnd;
    }
    return pack.defaultFiscalYearEnd;
  }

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
    getDefaultFiscalYearEnd,
    getModules,
    hasModule(countryCode: string, moduleId: string, entityTypeId?: string) {
      return getModules(countryCode, entityTypeId).includes(moduleId);
    },
  });
}
