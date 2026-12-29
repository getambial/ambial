import type { CountryPack, FieldScope, FieldSpec } from "@ambial/core/country";
import type { BillingParty } from "@ambial/core/invoices";
import { createDefaultCountryPackRegistry } from "@ambial/countries";

export const countryPackRegistry = createDefaultCountryPackRegistry();

const COUNTRY_NAME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  gb: "GB",
  uk: "GB",
  "united kingdom": "GB",
  "great britain": "GB",
  britain: "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  "northern ireland": "GB",
});

export class CountryFieldValidationError extends Error {
  constructor(
    public readonly fieldId: string,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CountryFieldValidationError";
  }
}

/**
 * Resolves the registered country pack for a company's ISO 3166-1 alpha-2 country code.
 */
export function getCountryPack(countryCode: string | null | undefined): CountryPack | undefined {
  if (!countryCode) return undefined;
  return countryPackRegistry.get(countryCode.trim().toUpperCase());
}

/**
 * Resolves a free-text party billing country name or ISO code to a registered country pack code.
 * Returns undefined for international countries without a registered pack so foreign addresses
 * are never constrained by another country's postcode grammar.
 */
export function resolveAddressCountryCode(
  rawCountry: string | null | undefined,
): string | undefined {
  if (!rawCountry) return undefined;
  const cleaned = rawCountry.trim().replace(/\s+/g, " ");
  if (!cleaned) return undefined;

  const upper = cleaned.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper) && countryPackRegistry.has(upper)) {
    return upper;
  }

  const aliased = COUNTRY_NAME_ALIASES[cleaned.toLowerCase()];
  if (aliased && countryPackRegistry.has(aliased)) {
    return aliased;
  }

  const byName = countryPackRegistry.packs.find(
    (pack) => pack.name.toLowerCase() === cleaned.toLowerCase(),
  );
  return byName?.countryCode;
}

export function getCountryFieldSpec(
  countryCode: string | null | undefined,
  fieldId: string,
  scope?: FieldScope,
): FieldSpec | undefined {
  if (!countryCode) return undefined;
  const code = countryCode.trim().toUpperCase();
  return countryPackRegistry.getFields(code, scope).find((field) => field.id === fieldId);
}

function validateOptionalField(
  countryCode: string | null | undefined,
  fieldId: string,
  scope: FieldScope,
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const spec = getCountryFieldSpec(countryCode, fieldId, scope);
  if (!spec) return trimmed;

  const result = spec.validate(trimmed);
  if (!result.valid) {
    throw new CountryFieldValidationError(fieldId, result.code, result.message);
  }
  return result.normalized;
}

/**
 * Validates and normalises party-scoped address fields (such as postcode) against the
 * party's own country pack, leaving international addresses outside registered packs untouched.
 */
export function validateAndNormalizePartyAddress<T extends BillingParty>(party: T): T {
  const addressCountryCode = resolveAddressCountryCode(party.country);
  if (!addressCountryCode || !party.postalCode.trim()) return party;

  const normalizedPostcode = validateOptionalField(
    addressCountryCode,
    "postcode",
    "party-address",
    party.postalCode,
  );
  if (normalizedPostcode === undefined || normalizedPostcode === party.postalCode) return party;
  return { ...party, postalCode: normalizedPostcode };
}

/**
 * Validates and normalises company-scoped registration and bank fields against the company's
 * registered country pack, plus party-scoped address fields against the seller's billing country.
 */
export function validateAndNormalizeSellerByCountry(
  seller: BillingParty,
  companyCountryCode: string | null | undefined,
): BillingParty {
  const withAddress = validateAndNormalizePartyAddress(seller);
  const pack = getCountryPack(companyCountryCode);
  if (!pack) return withAddress;

  const next: BillingParty = { ...withAddress };
  if (next.companyNumber !== undefined) {
    next.companyNumber = validateOptionalField(
      pack.countryCode,
      "company-number",
      "company",
      next.companyNumber,
    );
  }
  if (next.vatNumber !== undefined) {
    next.vatNumber = validateOptionalField(
      pack.countryCode,
      "vat-number",
      "company",
      next.vatNumber,
    );
  }
  if (next.sortCode !== undefined) {
    next.sortCode = validateOptionalField(
      pack.countryCode,
      "sort-code",
      "bank-account",
      next.sortCode,
    );
  }
  if (next.accountNumber !== undefined) {
    next.accountNumber = validateOptionalField(
      pack.countryCode,
      "account-number",
      "bank-account",
      next.accountNumber,
    );
  }
  return next;
}
