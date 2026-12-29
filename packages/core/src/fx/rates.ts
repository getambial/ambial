import { type Currency, isCurrency } from "../money/index.ts";
import { FxValidationError } from "./errors.ts";

export type FxRateInput = {
  /** ISO calendar date YYYY-MM-DD. */
  date: string;
  /** Source currency (1 unit of `from` equals `rate` units of `to`). */
  from: Currency;
  /** Quote/target currency. */
  to: Currency;
  /** Positive canonical decimal string representing units of `to` per 1 unit of `from`. */
  rate: string;
  /** Optional source attribution (e.g. ECB reference URL or bank deal ID). */
  source?: string;
};

export type FxRate = Readonly<{
  date: string;
  from: Currency;
  to: Currency;
  rate: string;
  source?: string;
}>;

export type FxResolutionMethod = "identity" | "direct" | "inverse" | "triangulated";

export type FxRateResolution = Readonly<{
  from: Currency;
  to: Currency;
  requestedDate: string;
  effectiveDate: string;
  method: FxResolutionMethod;
  pivotCurrency?: Currency;
  /** Exact rational multiplier (units of `to` per 1 unit of `from`) = numerator / denominator. */
  numerator: bigint;
  denominator: bigint;
  legs: readonly FxRate[];
}>;

export type FxLookupOptions = {
  /** Maximum calendar-day staleness allowed for prior observations (default 7). */
  maxAgeDays?: number;
  /** Allow exact reciprocal inversion of `to -> from` observations (default true). */
  allowInverse?: boolean;
  /** Optional ordered pivot currencies for 2-leg triangulation (e.g. `["EUR", "USD"]`). */
  pivotCurrencies?: readonly Currency[];
};

export type FxRateTable = Readonly<{
  rates: readonly FxRate[];
  lookup(
    from: Currency,
    to: Currency,
    date: string,
    options?: FxLookupOptions,
  ): FxRateResolution | null;
}>;

const DAY_MS = 86_400_000;
const DEFAULT_MAX_AGE_DAYS = 7;

type ParsedFxRate = {
  rate: FxRate;
  numerator: bigint;
  denominator: bigint;
};

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseIsoCalendarDay(value: string, label = "Date"): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new FxValidationError("invalid-date", `${label} must be a valid YYYY-MM-DD date`);
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new FxValidationError("invalid-date", `${label} must be a valid YYYY-MM-DD date`);
  }
  return Math.floor(date.getTime() / DAY_MS);
}

function dayToIsoDate(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function assertCurrency(currency: unknown, label: string): asserts currency is Currency {
  if (!isCurrency(currency)) {
    throw new FxValidationError(
      "invalid-currency",
      `Unsupported ISO 4217 ${label} currency: ${String(currency)}`,
    );
  }
}

function parsePositiveRate(rate: string): { numerator: bigint; denominator: bigint } {
  if (typeof rate !== "string") {
    throw new FxValidationError(
      "invalid-rate",
      "FX rate must be a positive canonical decimal string",
    );
  }
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(rate);
  if (!match || match[0] !== rate) {
    throw new FxValidationError("invalid-rate", `Invalid FX rate: ${rate}`);
  }
  const whole = match[1] ?? "0";
  const frac = match[2] ?? "";
  const denominator = 10n ** BigInt(frac.length);
  const numerator = BigInt(whole) * denominator + (frac ? BigInt(frac) : 0n);
  if (numerator <= 0n) {
    throw new FxValidationError("invalid-rate", `FX rate must be positive: ${rate}`);
  }
  return { numerator, denominator };
}

function pairKey(from: Currency, to: Currency): string {
  return `${from}->${to}`;
}

export function createFxRateTable(inputs: readonly FxRateInput[]): FxRateTable {
  const byPair = new Map<string, Map<number, ParsedFxRate>>();
  const rates: FxRate[] = [];

  for (const input of inputs) {
    const day = parseIsoCalendarDay(input.date, "FX rate date");
    assertCurrency(input.from, "source");
    assertCurrency(input.to, "target");
    if (input.from === input.to) {
      throw new FxValidationError(
        "same-currency-rate",
        `FX rate source and target currency must differ: ${input.from}`,
      );
    }
    const { numerator, denominator } = parsePositiveRate(input.rate);
    const key = pairKey(input.from, input.to);
    let byDay = byPair.get(key);
    if (!byDay) {
      byDay = new Map();
      byPair.set(key, byDay);
    }
    if (byDay.has(day)) {
      throw new FxValidationError(
        "duplicate-rate",
        `Duplicate FX rate for ${input.from}->${input.to} on ${input.date}`,
      );
    }
    const source = typeof input.source === "string" ? input.source.trim() || undefined : undefined;
    const rate: FxRate = Object.freeze({
      date: input.date,
      from: input.from,
      to: input.to,
      rate: input.rate,
      ...(source !== undefined ? { source } : {}),
    });
    byDay.set(day, { rate, numerator, denominator });
    rates.push(rate);
  }

  const observedDays = [
    ...new Set([...byPair.values()].flatMap((dayMap) => [...dayMap.keys()])),
  ].sort((a, b) => a - b);

  const frozenRates = Object.freeze(
    [...rates].sort(
      (a, b) =>
        compareAscii(a.date, b.date) || compareAscii(a.from, b.from) || compareAscii(a.to, b.to),
    ),
  );

  function singleLegOnDay(
    from: Currency,
    to: Currency,
    day: number,
    allowInverse: boolean,
  ): { method: "direct" | "inverse"; numerator: bigint; denominator: bigint; rate: FxRate } | null {
    const direct = byPair.get(pairKey(from, to))?.get(day);
    if (direct) {
      return {
        method: "direct",
        numerator: direct.numerator,
        denominator: direct.denominator,
        rate: direct.rate,
      };
    }
    if (allowInverse) {
      const inverse = byPair.get(pairKey(to, from))?.get(day);
      if (inverse) {
        return {
          method: "inverse",
          numerator: inverse.denominator,
          denominator: inverse.numerator,
          rate: inverse.rate,
        };
      }
    }
    return null;
  }

  return Object.freeze({
    rates: frozenRates,
    lookup(
      from: Currency,
      to: Currency,
      date: string,
      options: FxLookupOptions = {},
    ): FxRateResolution | null {
      assertCurrency(from, "source");
      assertCurrency(to, "target");
      const requestedDay = parseIsoCalendarDay(date, "Lookup date");
      const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
      if (typeof maxAgeDays !== "number" || !Number.isSafeInteger(maxAgeDays) || maxAgeDays < 0) {
        throw new FxValidationError(
          "invalid-max-age",
          `maxAgeDays must be a non-negative safe integer: ${String(maxAgeDays)}`,
        );
      }
      const allowInverse = options.allowInverse ?? true;
      const pivots = options.pivotCurrencies ?? [];
      for (const pivot of pivots) {
        assertCurrency(pivot, "pivot");
      }

      if (from === to) {
        return Object.freeze({
          from,
          to,
          requestedDate: date,
          effectiveDate: date,
          method: "identity",
          numerator: 1n,
          denominator: 1n,
          legs: Object.freeze([]),
        });
      }

      // Binary search for the latest stored observation day <= requestedDay so lookup runs in
      // O(log D + k) even for large maxAgeDays (e.g. Number.MAX_SAFE_INTEGER).
      // Same-day resolution prefers direct > inverse > 2-leg same-day triangulation.
      let lo = 0;
      let hi = observedDays.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((observedDays[mid] as number) <= requestedDay) lo = mid + 1;
        else hi = mid;
      }

      const earliestDay = requestedDay - maxAgeDays;
      for (let i = lo - 1; i >= 0; i--) {
        const day = observedDays[i] as number;
        if (day < earliestDay) break;

        const single = singleLegOnDay(from, to, day, allowInverse);
        if (single) {
          return Object.freeze({
            from,
            to,
            requestedDate: date,
            effectiveDate: dayToIsoDate(day),
            method: single.method,
            numerator: single.numerator,
            denominator: single.denominator,
            legs: Object.freeze([single.rate]),
          });
        }

        for (const pivot of pivots) {
          if (pivot === from || pivot === to) continue;
          const leg1 = singleLegOnDay(from, pivot, day, allowInverse);
          if (!leg1) continue;
          const leg2 = singleLegOnDay(pivot, to, day, allowInverse);
          if (!leg2) continue;
          return Object.freeze({
            from,
            to,
            requestedDate: date,
            effectiveDate: dayToIsoDate(day),
            method: "triangulated",
            pivotCurrency: pivot,
            numerator: leg1.numerator * leg2.numerator,
            denominator: leg1.denominator * leg2.denominator,
            legs: Object.freeze([leg1.rate, leg2.rate]),
          });
        }
      }

      return null;
    },
  });
}
