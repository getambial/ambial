import { type Currency, currencies, currencyDecimals, isCurrency } from "@ambial/core/money";

/**
 * Currently selectable reporting currencies actively published by ECB (plus EUR itself).
 * Discontinued currencies (such as BGN after Bulgaria's 1 Jan 2026 euro adoption) are excluded
 * from company reporting currency selection while remaining supported in `ecbBackedCurrencies`
 * for historical valuation.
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

/** Backwards-compatible alias for selectable FX-backed reporting currencies. */
export const appCurrencies = reportingCurrencies;
export type AppCurrency = ReportingCurrency;

const reportingCurrencySet = new Set<string>(reportingCurrencies);

export function isReportingCurrency(value: unknown): value is ReportingCurrency {
  return typeof value === "string" && reportingCurrencySet.has(value);
}

export const isAppCurrency = isReportingCurrency;

/**
 * Currencies that have current or historical observations in the ECB archive (includes
 * discontinued currencies such as BGN so pre-2026 records continue to value cleanly).
 */
export const ecbBackedCurrencies = [
  ...reportingCurrencies,
  "BGN",
] as const satisfies readonly Currency[];

export type EcbBackedCurrency = (typeof ecbBackedCurrencies)[number];

const ecbBackedCurrencySet = new Set<string>(ecbBackedCurrencies);

export function isEcbBackedCurrency(value: unknown): value is EcbBackedCurrency {
  return typeof value === "string" && ecbBackedCurrencySet.has(value);
}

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

// Supplemental active/precious ISO 4217 codes in case an older ICU build omits recent updates.
const EXTRA_ISO_4217_CODES = [
  "AFN",
  "ALL",
  "AMD",
  "ANG",
  "AOA",
  "ARS",
  "AWG",
  "AZN",
  "BAM",
  "BBD",
  "BDT",
  "BHD",
  "BIF",
  "BMD",
  "BND",
  "BOB",
  "BSD",
  "BTN",
  "BWP",
  "BYN",
  "BZD",
  "CDF",
  "CLF",
  "CLP",
  "COP",
  "CRC",
  "CUP",
  "CVE",
  "DJF",
  "DOP",
  "DZD",
  "EGP",
  "ERN",
  "ETB",
  "FJD",
  "FKP",
  "GEL",
  "GHS",
  "GIP",
  "GMD",
  "GNF",
  "GTQ",
  "GYD",
  "HNL",
  "HTG",
  "IQD",
  "IRR",
  "JMD",
  "JOD",
  "KES",
  "KGS",
  "KHR",
  "KMF",
  "KPW",
  "KWD",
  "KYD",
  "KZT",
  "LAK",
  "LBP",
  "LKR",
  "LRD",
  "LSL",
  "LYD",
  "MAD",
  "MDL",
  "MGA",
  "MKD",
  "MMK",
  "MNT",
  "MOP",
  "MRU",
  "MUR",
  "MVR",
  "MWK",
  "MZN",
  "NAD",
  "NGN",
  "NIO",
  "NPR",
  "OMR",
  "PAB",
  "PEN",
  "PGK",
  "PKR",
  "PYG",
  "QAR",
  "RSD",
  "RUB",
  "RWF",
  "SAR",
  "SBD",
  "SCR",
  "SDG",
  "SLE",
  "SOS",
  "SRD",
  "SSP",
  "STN",
  "SVC",
  "SYP",
  "SZL",
  "TJS",
  "TMT",
  "TND",
  "TOP",
  "TTD",
  "TWD",
  "TZS",
  "UAH",
  "UGX",
  "UYU",
  "UZS",
  "VED",
  "VES",
  "VND",
  "VUV",
  "WST",
  "XAF",
  "XAG",
  "XAU",
  "XCD",
  "XCG",
  "XDR",
  "XOF",
  "XPF",
  "YER",
  "ZMW",
  "ZWG",
];

const ISO_4217_CURRENCY_CODES: ReadonlySet<string> = (() => {
  const codes = new Set<string>(EXTRA_ISO_4217_CODES);
  if (typeof Intl !== "undefined" && typeof Intl.supportedValuesOf === "function") {
    try {
      for (const code of Intl.supportedValuesOf("currency")) {
        codes.add(code.toUpperCase());
      }
    } catch {
      // Fall back to supplemental + kernel codes.
    }
  }
  return codes;
})();

/** Returns true when `code` is a recognised ISO 4217 currency code (including non-kernel currencies). */
export function isKnownIso4217Currency(code: string): boolean {
  const upper = code.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(upper)) return false;
  return isCurrency(upper) || ISO_4217_CURRENCY_CODES.has(upper);
}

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
