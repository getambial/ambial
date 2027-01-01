import "server-only";

/**
 * Validates an external approval or operation idempotency key verbatim (without mutating
 * whitespace) so historical pre-upgrade keys preserve exact identity and never collide.
 * Rejects blank strings, unpaired UTF-16 surrogates (via `isWellFormed()`), and NUL bytes so
 * distinct JavaScript strings map 1-to-1 to distinct PostgreSQL UTF-8 `text` keys and
 * code-unit sorting matches database key identity without deadlocks.
 */
export function validateIdempotencyKey(value: unknown, maxLength = 120): string | null {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\u0000")) {
    return null;
  }
  if (!value.trim() || value.length > maxLength) {
    return null;
  }
  return value;
}

/**
 * Validates and trims an idempotency key for stores that have always persisted trimmed keys.
 */
export function normalizeTrimmedIdempotencyKey(value: unknown, maxLength = 120): string | null {
  const valid = validateIdempotencyKey(value, maxLength);
  return valid ? valid.trim() : null;
}

/** Strict locale-independent UTF-16 code-unit comparator (total order over well-formed strings). */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
