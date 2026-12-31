import { type Currency, currencies, currencyDecimals, isCurrency } from "@ambial/core/money";

/**
 * Currencies backed by our reference FX reporting valuation pipeline
 * (all ISO 4217 currencies published by ECB, plus EUR itself).
 * Kept distinct from `nativeCurrencies` (all 49 kernel currencies allowed on native records)
 * and `verifiedConnectorCurrencies` (explicitly verified bank/payment connector currencies).
 */
export const reportingCurrencies = [
  "GBP",
  "EUR",
  "USD",
  "CHF",
  "CAD",
  "AUD",
  "JPY",
  "SEK",
  "NOK",
  "DKK",
  "PLN",
  "CZK",
  "HUF",
  "RON",
  "BGN",
  "ISK",
  "TRY",
  "BRL",
  "CNY",
  "HKD",
  "IDR",
  "ILS",
  "INR",
  "KRW",
  "MXN",
  "MYR",
  "NZD",
  "PHP",
  "SGD",
  "THB",
  "ZAR",
] as const satisfies readonly Currency[];

export type ReportingCurrency = (typeof reportingCurrencies)[number];

/** Backwards-compatible alias for FX-backed reporting currencies. */
export const appCurrencies = reportingCurrencies;
export type AppCurrency = ReportingCurrency;

const reportingCurrencySet = new Set<string>(reportingCurrencies);

export function isReportingCurrency(value: unknown): value is ReportingCurrency {
  return typeof value === "string" && reportingCurrencySet.has(value);
}

export const isAppCurrency = isReportingCurrency;

/**
 * Currencies verified for live bank/payment connectors and CSV statement importers.
 * Kept separate from `reportingCurrencies` until per-connector currency scaling adapters
 * (for example Stripe's ISK/HUF/TWD quirks) are verified and enabled explicitly.
 */
export const verifiedConnectorCurrencies = [
  "GBP",
  "EUR",
  "USD",
] as const satisfies readonly Currency[];

export type VerifiedConnectorCurrency = (typeof verifiedConnectorCurrencies)[number];

const verifiedConnectorCurrencySet = new Set<string>(verifiedConnectorCurrencies);

export function isVerifiedConnectorCurrency(value: unknown): value is VerifiedConnectorCurrency {
  return typeof value === "string" && verifiedConnectorCurrencySet.has(value);
}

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

const displayNamesByLocale = new Map<string, Intl.DisplayNames>();

function currencyDisplayNames(locale: string): Intl.DisplayNames | null {
  if (typeof Intl === "undefined" || typeof Intl.DisplayNames !== "function") return null;
  let cached = displayNamesByLocale.get(locale);
  if (!cached) {
    try {
      cached = new Intl.DisplayNames([locale], { type: "currency" });
      displayNamesByLocale.set(locale, cached);
    } catch {
      return null;
    }
  }
  return cached;
}

/** Formats an ISO 4217 code with its localised display name, e.g. `GBP (British Pound)`. */
export function formatCurrencyLabel(code: Currency, locale = "en-GB"): string {
  const name = currencyDisplayNames(locale)?.of(code);
  if (!name || name.toUpperCase() === code) return code;
  return `${code} (${name})`;
}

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
