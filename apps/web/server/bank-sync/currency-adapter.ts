import {
  type Currency,
  currencyDecimals,
  isCurrency,
  type Money,
  parseMoney,
} from "@ambial/core/money";

/**
 * Per-connector verified currency adapters.
 *
 * Each external provider has its own currency set and minor-unit scaling rules. Never assume
 * every provider's integer amount matches ISO 4217 `currencyDecimals(currency)` blindly:
 * - Starling Bank only supports GBP, EUR and USD (all 2-decimal ISO minor units).
 * - Enable Banking transmits explicit decimal strings and supports all 49 ISO 4217 kernel
 *   currencies (validating exact minor-unit precision without silent rounding).
 * - Stripe transmits integer minor units for all 49 ISO 4217 kernel currencies, EXCEPT `ISK`
 *   which Stripe represents at 2-decimal scale (100 Stripe units = 1 ISK) while ISO 4217
 *   and `@ambial/core/money` represent `ISK` at 0-decimal scale. Non-multiple fractional ISK
 *   values fail closed rather than silently rounding or overstating by 100x.
 */

export const STARLING_VERIFIED_CURRENCIES = [
  "GBP",
  "EUR",
  "USD",
] as const satisfies readonly Currency[];
export type StarlingVerifiedCurrency = (typeof STARLING_VERIFIED_CURRENCIES)[number];

const starlingCurrencySet = new Set<string>(STARLING_VERIFIED_CURRENCIES);

export function parseStarlingCurrency(raw: unknown): StarlingVerifiedCurrency | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  return starlingCurrencySet.has(upper) ? (upper as StarlingVerifiedCurrency) : null;
}

export function parseStarlingMinorUnits(
  rawCurrency: unknown,
  rawMinorUnits: unknown,
): { currency: StarlingVerifiedCurrency; minorUnits: bigint } | null {
  const currency = parseStarlingCurrency(rawCurrency);
  if (!currency) return null;
  if (typeof rawMinorUnits !== "number" || !Number.isSafeInteger(rawMinorUnits)) return null;
  return { currency, minorUnits: BigInt(rawMinorUnits) };
}

export function parseEnableBankingCurrency(raw: unknown): Currency | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  return isCurrency(upper) ? upper : null;
}

/**
 * Currencies whose Stripe API integer scale differs from ISO 4217 `currencyDecimals(currency)`.
 * Stripe's API encodes `ISK` in hundredths (2 decimals), whereas ISO 4217 defines `ISK` with
 * 0 decimals (`HUF` and `TWD` are 2-decimal in both Stripe API and ISO 4217; `JPY`/`KRW`/`CLP`/`VND`
 * are 0-decimal in both; `BHD`/`JOD`/`KWD`/`OMR`/`TND` are 3-decimal in both).
 */
const STRIPE_API_SCALE_OVERRIDES: Readonly<Partial<Record<Currency, 0 | 2 | 3>>> = {
  ISK: 2,
};

export function stripeApiDecimals(currency: Currency): 0 | 2 | 3 {
  return STRIPE_API_SCALE_OVERRIDES[currency] ?? currencyDecimals(currency);
}

export function parseStripeCurrency(raw: unknown): Currency | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  return isCurrency(upper) ? upper : null;
}

/**
 * Converts a Stripe API integer amount into exact ISO 4217 `bigint` minor units for `currency`.
 * Returns `null` if the input is not a safe integer or if scaling from Stripe's API representation
 * to ISO minor units would lose non-zero fractional precision (for example, a non-whole ISK subunit).
 */
export function convertStripeApiMinorUnits(rawAmount: unknown, currency: Currency): bigint | null {
  if (typeof rawAmount !== "number" || !Number.isSafeInteger(rawAmount)) return null;
  const raw = BigInt(rawAmount);
  const apiDec = stripeApiDecimals(currency);
  const isoDec = currencyDecimals(currency);
  if (apiDec === isoDec) return raw;
  if (apiDec > isoDec) {
    const factor = 10n ** BigInt(apiDec - isoDec);
    if (raw % factor !== 0n) return null;
    return raw / factor;
  }
  const factor = 10n ** BigInt(isoDec - apiDec);
  return raw * factor;
}

/**
 * Parses a decimal string from a Stripe Itemized Payout Reconciliation CSV into exact ISO minor
 * units, allowing lossless trailing zero decimals (e.g. `"100.00"` for 0-decimal `ISK`/`JPY`)
 * while rejecting any non-zero fractional precision that does not fit `currency`.
 */
export function parseStripeCsvDecimal(raw: string, currency: Currency): Money | null {
  const trimmed = raw.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === "-" ? "-" : "";
  const whole = match[2] ?? "0";
  const frac = match[3] ?? "";
  const decimals = currencyDecimals(currency);
  if (frac.length > decimals) {
    const excess = frac.slice(decimals);
    if (/[^0]/.test(excess)) return null;
  }
  const kept = frac.slice(0, decimals);
  const normalized = decimals === 0 || !kept ? `${sign}${whole}` : `${sign}${whole}.${kept}`;
  try {
    return parseMoney(normalized, currency);
  } catch {
    return null;
  }
}
