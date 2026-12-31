import { type Currency, currencies, currencyDecimals, isCurrency } from "@ambial/core/money";

/**
 * Currencies backed by our reference FX reporting valuation pipeline.
 * Kept distinct from `nativeCurrencies` (all 49 kernel currencies allowed on native records).
 */
export const reportingCurrencies = ["GBP", "EUR", "USD"] as const satisfies readonly Currency[];

export type ReportingCurrency = (typeof reportingCurrencies)[number];

/** Backwards-compatible alias for FX-backed reporting currencies (widened alongside ECB FX). */
export const appCurrencies = reportingCurrencies;
export type AppCurrency = ReportingCurrency;

export function isReportingCurrency(value: unknown): value is ReportingCurrency {
  return typeof value === "string" && (reportingCurrencies as readonly string[]).includes(value);
}

export const isAppCurrency = isReportingCurrency;

const PRIORITY_CURRENCIES: readonly Currency[] = ["GBP", "EUR", "USD", "CHF", "CAD", "AUD", "JPY"];

/**
 * All 49 ISO 4217 currencies supported natively by `@ambial/core/money`,
 * ordered with common currencies first for form ergonomics.
 */
export const nativeCurrencies: readonly Currency[] = Object.freeze([
  ...PRIORITY_CURRENCIES,
  ...currencies.filter((code) => !PRIORITY_CURRENCIES.includes(code)),
]);

export const isNativeCurrency = isCurrency;

/**
 * Rescales an unsigned decimal input string to `targetCurrency`'s exact minor-unit scale
 * ONLY when the value is losslessly representable (i.e. any dropped trailing digits are zeroes).
 * Non-zero fractional precision that does not fit `targetCurrency` (e.g. "100.50" -> JPY or
 * "12.345" -> GBP) is left untouched so validation surfaces it for explicit human correction.
 */
export function rescaleExactDecimalInput(raw: string, targetCurrency: Currency): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return raw;
  const whole = match[1] ?? "0";
  const frac = match[2] ?? "";
  const decimals = currencyDecimals(targetCurrency);
  if (frac.length > decimals) {
    const excess = frac.slice(decimals);
    if (/[^0]/.test(excess)) return raw;
    const kept = frac.slice(0, decimals);
    return decimals === 0 ? whole : `${whole}.${kept}`;
  }
  return decimals === 0 ? whole : `${whole}.${frac.padEnd(decimals, "0")}`;
}
