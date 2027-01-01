import "server-only";

/**
 * Complete set of ECMAScript `String.prototype.trim()` whitespace code points so PostgreSQL
 * `btrim(col, ECMA_TRIM_CHARS)` matches JavaScript `.trim()` identically, including Unicode spaces.
 */
export const ECMA_TRIM_CHARS =
  " \t\n\r\v\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

/**
 * Maximum trimmed length for idempotency keys stored in receipt tables introduced in migration 0040
 * (`director_loan_advance_approval`, `company_opening_balance_operation`,
 * `statement_expense_approval`, and `invoice_payment_match_approval`).
 */
export const MAX_NEW_RECEIPT_KEY_LENGTH = 120;

/**
 * Validates an external approval or operation idempotency key verbatim (without mutating
 * whitespace) so historical pre-upgrade keys preserve exact identity and never collide.
 * Rejects blank strings, unpaired UTF-16 surrogates (via `isWellFormed()`), and NUL bytes so
 * distinct JavaScript strings map 1-to-1 to distinct PostgreSQL UTF-8 `text` keys and
 * code-unit sorting matches database key identity without deadlocks.
 */
export function validateIdempotencyKey(value: unknown, maxLength?: number): string | null {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\u0000")) {
    return null;
  }
  if (!value.trim() || (maxLength !== undefined && value.length > maxLength)) {
    return null;
  }
  return value;
}

/**
 * Validates and trims an idempotency key to its canonical form, enforcing `maxLength` against
 * Unicode code points after trimming to match PostgreSQL `length(text)` constraints.
 */
export function normalizeTrimmedIdempotencyKey(value: unknown, maxLength?: number): string | null {
  const valid = validateIdempotencyKey(value);
  if (!valid) return null;
  const trimmed = valid.trim();
  if (maxLength !== undefined && Array.from(trimmed).length > maxLength) {
    return null;
  }
  return trimmed;
}

/** Strict locale-independent UTF-16 code-unit comparator (total order over well-formed strings). */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
