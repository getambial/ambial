/**
 * Neutralises spreadsheet formula injection prefixes per OWASP CSV Injection guidance
 * (including leading whitespace before formula characters, ASCII control prefixes, and
 * full-width equivalents) before RFC 4180 quoting.
 */
const FORMULA_PREFIX = /^[\t\r\n ]*[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/;

export function safeCsvText(value: string): string {
  return FORMULA_PREFIX.test(value) ? `'${value}` : value;
}

export function csvEscape(value: string): string {
  const safe = safeCsvText(value);
  return `"${safe.replaceAll('"', '""')}"`;
}
