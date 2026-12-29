import {
  type Currency,
  type Money,
  type RoundingMode,
  createMoney,
  currencyDecimals,
  divideWithRounding,
  isRoundingMode,
} from "../money/index.ts";
import { FxValidationError } from "./errors.ts";
import type { FxLookupOptions, FxRateResolution, FxRateTable } from "./rates.ts";

export type ConvertMoneyOptions = FxLookupOptions & {
  rounding?: RoundingMode;
};

export type ConvertedMoney<Target extends Currency = Currency> = Readonly<{
  original: Money;
  converted: Money<Target>;
  resolution: FxRateResolution;
}>;

export function assertFxRoundingMode(mode: unknown): asserts mode is RoundingMode {
  if (!isRoundingMode(mode)) {
    throw new FxValidationError(
      "invalid-rounding-mode",
      `Unsupported rounding mode: ${String(mode)}`,
    );
  }
}

/**
 * Converts a monetary amount into `targetCurrency` on `date` using exact rational arithmetic
 * and ISO 4217 decimal scaling. Returns `null` if no FX rate can be resolved within options.
 */
export function tryConvertMoney<Target extends Currency>(
  table: FxRateTable,
  amount: Money,
  targetCurrency: Target,
  date: string,
  options: ConvertMoneyOptions = {},
): ConvertedMoney<Target> | null {
  const validated = createMoney(amount.minorUnits, amount.currency);
  const rounding = options.rounding ?? "half-away-from-zero";
  assertFxRoundingMode(rounding);

  const resolution = table.lookup(validated.currency, targetCurrency, date, options);
  if (!resolution) return null;

  if (validated.currency === targetCurrency) {
    return Object.freeze({
      original: validated,
      converted: createMoney(validated.minorUnits, targetCurrency),
      resolution,
    });
  }

  const decimalDiff = currencyDecimals(targetCurrency) - currencyDecimals(validated.currency);
  const numeratorScale = decimalDiff > 0 ? 10n ** BigInt(decimalDiff) : 1n;
  const denominatorScale = decimalDiff < 0 ? 10n ** BigInt(-decimalDiff) : 1n;

  const convertedMinorUnits = divideWithRounding(
    validated.minorUnits * resolution.numerator * numeratorScale,
    resolution.denominator * denominatorScale,
    rounding,
  );

  return Object.freeze({
    original: validated,
    converted: createMoney(convertedMinorUnits, targetCurrency),
    resolution,
  });
}

/**
 * Converts a monetary amount into `targetCurrency` on `date`, throwing `FxValidationError`
 * (`missing-rate`) when no rate is available within the configured staleness window.
 */
export function convertMoney<Target extends Currency>(
  table: FxRateTable,
  amount: Money,
  targetCurrency: Target,
  date: string,
  options: ConvertMoneyOptions = {},
): ConvertedMoney<Target> {
  const result = tryConvertMoney(table, amount, targetCurrency, date, options);
  if (!result) {
    throw new FxValidationError(
      "missing-rate",
      `No FX rate found for ${amount.currency}->${targetCurrency} on or before ${date}`,
    );
  }
  return result;
}
