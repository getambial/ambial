import { type Currency, currencies, isCurrency } from "@ambial/core/money";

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
