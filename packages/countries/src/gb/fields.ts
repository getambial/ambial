import type { FieldSpec, FieldValidationResult } from "@ambial/core/country";

// Official Royal Mail / BS 7666 UK postcode grammar (including special GIR 0AA).
// Excludes C, I, K, M, O, V from final two inward letters.
const UK_POSTCODE_REGEX =
  /^(?:GIR 0AA|(?:(?:[A-PR-UWYZ][0-9]{1,2})|(?:[A-PR-UWYZ][A-HK-Y][0-9]{1,2})|(?:[A-PR-UWYZ][0-9][A-HJKPSTUW])|(?:[A-PR-UWYZ][A-HK-Y][0-9][ABEHMNPRVWXY])) [0-9][ABD-HJLNP-UW-Z]{2})$/;

const UK_COMPANY_NUMBER_REGEX = /^(?:\d{8}|[A-Z]{2}\d{6}|R0\d{6})$/;
const VAT_WEIGHTS = [8, 7, 6, 5, 4, 3, 2] as const;
const UTR_WEIGHTS = [6, 7, 8, 9, 10, 5, 4, 3, 2] as const;
const UTR_CHECK_DIGITS = "21987654321";

function stripAlnumUpper(raw: string): string {
  return typeof raw === "string" ? raw.replace(/[\s-]+/g, "").toUpperCase() : "";
}

export function normalizeUkPostcode(raw: string): string {
  const compact = typeof raw === "string" ? raw.replace(/\s+/g, "").toUpperCase() : "";
  if (compact.length <= 3) return compact;
  return `${compact.slice(0, -3)} ${compact.slice(-3)}`;
}

export function validateUkPostcode(raw: string): FieldValidationResult {
  const normalized = normalizeUkPostcode(raw);
  if (!normalized) {
    return Object.freeze({ valid: false, code: "required", message: "Enter a UK postcode." });
  }
  if (!UK_POSTCODE_REGEX.test(normalized)) {
    return Object.freeze({
      valid: false,
      code: "invalid-uk-postcode",
      message: "Enter a valid UK postcode, such as SW1A 1AA.",
    });
  }
  return Object.freeze({ valid: true, normalized });
}

export function normalizeUkCompanyNumber(raw: string): string {
  return stripAlnumUpper(raw);
}

export function validateUkCompanyNumber(raw: string): FieldValidationResult {
  const normalized = normalizeUkCompanyNumber(raw);
  if (!normalized) {
    return Object.freeze({
      valid: false,
      code: "required",
      message: "Enter a Companies House registration number.",
    });
  }
  if (!UK_COMPANY_NUMBER_REGEX.test(normalized) || normalized === "00000000") {
    return Object.freeze({
      valid: false,
      code: "invalid-uk-company-number",
      message: "Enter an 8-character Companies House number, such as 01234567 or SC123456.",
    });
  }
  return Object.freeze({ valid: true, normalized });
}

export function normalizeUkVatNumber(raw: string): string {
  const compact = stripAlnumUpper(raw);
  if (!compact) return "";
  if (compact.startsWith("GB") || compact.startsWith("XI")) return compact;
  // Only auto-prepend GB to bare UK numeric or government/health identifiers; preserve
  // foreign country prefixes (e.g. FR, DE, NL) so validation rejects them accurately.
  if (/^\d+$/.test(compact) || /^(?:GD|HA)\d+$/.test(compact)) {
    return `GB${compact}`;
  }
  return compact;
}

function passesUkVatMod97(nineDigits: string): boolean {
  const base = Number(nineDigits.slice(0, 7));
  const check = Number(nineDigits.slice(7, 9));
  if (base === 0 || check >= 97) return false;

  let weightedSum = 0;
  for (let i = 0; i < 7; i++) {
    weightedSum += Number(nineDigits[i]) * (VAT_WEIGHTS[i] ?? 0);
  }
  const rem = (weightedSum + check) % 97;
  // Official HMRC / VIES Modulus 97 (pre-2010) and Modulus 97-55 (post-2009) with range exclusions:
  // Mod 97-55 adds 55 before reducing mod 97: (weightedSum + check + 55) % 97 === 0.
  const isStandardMod97 =
    rem === 0 &&
    base < 9990001 &&
    (base < 100000 || base > 999999) &&
    (base < 9490001 || base > 9700000);
  const isMod9755 = (weightedSum + check + 55) % 97 === 0 && base >= 1000001;
  return isStandardMod97 || isMod9755;
}

export function validateUkVatNumber(raw: string): FieldValidationResult {
  const normalized = normalizeUkVatNumber(raw);
  if (!normalized) {
    return Object.freeze({
      valid: false,
      code: "required",
      message: "Enter a UK VAT registration number.",
    });
  }
  const prefix = normalized.slice(0, 2);
  const body = normalized.slice(2);
  if (prefix !== "GB" && prefix !== "XI") {
    return Object.freeze({
      valid: false,
      code: "invalid-uk-vat-number",
      message: "Enter a valid UK VAT number starting with GB or XI.",
    });
  }

  // Government departments (GD000-GD499) and health authorities (HA500-HA999)
  if (/^GD[0-4]\d{2}$/.test(body) || /^HA[5-9]\d{2}$/.test(body)) {
    return Object.freeze({ valid: true, normalized });
  }

  // Standard 9-digit trader or 12-digit branch trader (branch 001-999)
  if (/^\d{9}$/.test(body)) {
    if (passesUkVatMod97(body)) {
      return Object.freeze({ valid: true, normalized });
    }
    return Object.freeze({
      valid: false,
      code: "invalid-uk-vat-checksum",
      message: "That UK VAT number failed the HMRC check-digit check.",
    });
  }

  if (/^\d{12}$/.test(body)) {
    const branch = Number(body.slice(9, 12));
    if (branch < 1) {
      return Object.freeze({
        valid: false,
        code: "invalid-uk-vat-number",
        message: "UK VAT branch code must be between 001 and 999.",
      });
    }
    if (passesUkVatMod97(body.slice(0, 9))) {
      return Object.freeze({ valid: true, normalized });
    }
    return Object.freeze({
      valid: false,
      code: "invalid-uk-vat-checksum",
      message: "That UK VAT branch number failed the HMRC check-digit check.",
    });
  }

  return Object.freeze({
    valid: false,
    code: "invalid-uk-vat-number",
    message: "Enter a 9- or 12-digit UK VAT number, such as GB123456782.",
  });
}

export function normalizeUkUtr(raw: string): string {
  return typeof raw === "string" ? raw.replace(/[\s-]+/g, "") : "";
}

function passesUkUtrMod11(tenDigits: string): boolean {
  if (tenDigits === "0000000000") return false;
  let weightedSum = 0;
  for (let i = 0; i < 9; i++) {
    weightedSum += Number(tenDigits[i + 1]) * (UTR_WEIGHTS[i] ?? 0);
  }
  const expected = UTR_CHECK_DIGITS[weightedSum % 11];
  return tenDigits[0] === expected;
}

export function validateUkUtr(raw: string): FieldValidationResult {
  const normalized = normalizeUkUtr(raw);
  if (!normalized) {
    return Object.freeze({
      valid: false,
      code: "required",
      message: "Enter a 10-digit Unique Taxpayer Reference (UTR).",
    });
  }
  if (!/^\d{10}$/.test(normalized)) {
    return Object.freeze({
      valid: false,
      code: "invalid-uk-utr",
      message: "Enter a 10-digit HMRC Unique Taxpayer Reference.",
    });
  }
  if (!passesUkUtrMod11(normalized)) {
    return Object.freeze({
      valid: false,
      code: "invalid-uk-utr-checksum",
      message: "That Unique Taxpayer Reference failed the HMRC check-digit check.",
    });
  }
  return Object.freeze({ valid: true, normalized });
}

export function normalizeUkSortCode(raw: string): string {
  const digits = typeof raw === "string" ? raw.replace(/[\s-]+/g, "") : "";
  if (/^\d{6}$/.test(digits)) {
    return `${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`;
  }
  return digits;
}

export function validateUkSortCode(raw: string): FieldValidationResult {
  const normalized = normalizeUkSortCode(raw);
  if (!normalized) {
    return Object.freeze({ valid: false, code: "required", message: "Enter a UK sort code." });
  }
  if (!/^\d{2}-\d{2}-\d{2}$/.test(normalized)) {
    return Object.freeze({
      valid: false,
      code: "invalid-uk-sort-code",
      message: "Enter a 6-digit UK sort code, such as 04-00-75.",
    });
  }
  return Object.freeze({ valid: true, normalized });
}

export function normalizeUkBankAccountNumber(raw: string): string {
  return typeof raw === "string" ? raw.replace(/[\s-]+/g, "") : "";
}

export function validateUkBankAccountNumber(raw: string): FieldValidationResult {
  const normalized = normalizeUkBankAccountNumber(raw);
  if (!normalized) {
    return Object.freeze({
      valid: false,
      code: "required",
      message: "Enter an 8-digit UK bank account number.",
    });
  }
  if (!/^\d{8}$/.test(normalized)) {
    return Object.freeze({
      valid: false,
      code: "invalid-uk-bank-account-number",
      message: "Enter an 8-digit UK bank account number.",
    });
  }
  return Object.freeze({ valid: true, normalized });
}

export const ukCompanyNumberField: FieldSpec = Object.freeze({
  id: "company-number",
  scope: "company",
  label: "Company number",
  placeholder: "01234567",
  hint: "8-character Companies House registration number.",
  maxLength: 8,
  normalize: normalizeUkCompanyNumber,
  validate: validateUkCompanyNumber,
});

export const ukVatNumberField: FieldSpec = Object.freeze({
  id: "vat-number",
  scope: "company",
  label: "VAT registration number",
  placeholder: "GB123456782",
  hint: "9- or 12-digit UK VAT number (GB or XI prefix).",
  maxLength: 14,
  normalize: normalizeUkVatNumber,
  validate: validateUkVatNumber,
});

export const ukUtrField: FieldSpec = Object.freeze({
  id: "utr",
  scope: "company",
  label: "Unique Taxpayer Reference (UTR)",
  placeholder: "2234567890",
  hint: "10-digit HMRC reference for Corporation Tax or Self Assessment.",
  maxLength: 10,
  normalize: normalizeUkUtr,
  validate: validateUkUtr,
});

export const ukPostcodeField: FieldSpec = Object.freeze({
  id: "postcode",
  scope: "party-address",
  label: "Postcode",
  placeholder: "SW1A 1AA",
  required: true,
  maxLength: 8,
  normalize: normalizeUkPostcode,
  validate: validateUkPostcode,
});

export const ukSortCodeField: FieldSpec = Object.freeze({
  id: "sort-code",
  scope: "bank-account",
  label: "Sort code",
  placeholder: "04-00-75",
  maxLength: 8,
  normalize: normalizeUkSortCode,
  validate: validateUkSortCode,
});

export const ukBankAccountNumberField: FieldSpec = Object.freeze({
  id: "account-number",
  scope: "bank-account",
  label: "Account number",
  placeholder: "12345678",
  maxLength: 8,
  normalize: normalizeUkBankAccountNumber,
  validate: validateUkBankAccountNumber,
});

export const ukFields: readonly FieldSpec[] = Object.freeze([
  ukCompanyNumberField,
  ukVatNumberField,
  ukUtrField,
  ukPostcodeField,
  ukSortCodeField,
  ukBankAccountNumberField,
]);
