import "server-only";

/**
 * Validates and trims an external approval or operation idempotency key.
 * Rejects unpaired UTF-16 surrogates (via `isWellFormed()`) and NUL bytes so
 * distinct JavaScript strings map 1-to-1 to distinct PostgreSQL UTF-8 `text`
 * keys and code-unit sorting matches database key identity without deadlocks.
 */
export function normalizeIdempotencyKey(value: unknown, maxLength = 120): string | null {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\u0000")) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    return null;
  }
  return trimmed;
}

/** Strict locale-independent UTF-16 code-unit comparator (total order over well-formed strings). */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
