import {
  type FxLookupOptions,
  type FxRate,
  type FxRateInput,
  type FxRateResolution,
  FxValidationError,
  createFxRateTable,
  tryConvertMoney,
} from "../fx/index.ts";
import { parseIsoCalendarDay } from "../fx/rates.ts";
import {
  type Currency,
  createMoney,
  deserializeMoney,
  type SerializedMoney,
  serializeMoney,
} from "../money/index.ts";

export type ProfitAndLossEntry = {
  id: string;
  kind: "invoice" | "other-income" | "bank-expense" | "personal-expense";
  date: string;
  amount: SerializedMoney;
};

export type ReportingRate = {
  date: string;
  currency: Currency;
  baseCurrency: Currency;
  /**
   * Effective units of `baseCurrency` per 1 unit of `currency` for reporting display.
   * Exact for direct rates; for inverse or triangulated conversions, monetary amounts are
   * always calculated directly from the exact rational ratio with single final rounding.
   */
  baseUnitsPerUnit: string;
  sourceUrl: string;
  method?: "direct" | "inverse" | "triangulated";
  pivotCurrency?: Currency;
  legs?: readonly FxRate[];
};

export type ValuationRateInput = FxRateInput | ReportingRate;

export type ValuationOptions = Pick<
  FxLookupOptions,
  "maxAgeDays" | "allowInverse" | "pivotCurrencies"
>;

export type ValuedProfitAndLossEntry = ProfitAndLossEntry & {
  converted: SerializedMoney | null;
  rate: ReportingRate | null;
};

export type ValuedProfitAndLoss = {
  currency: Currency;
  income: SerializedMoney | null;
  expenses: SerializedMoney | null;
  profit: SerializedMoney | null;
  missingCount: number;
  entries: ValuedProfitAndLossEntry[];
};

export const MAX_RATE_AGE_DAYS = 7;

function toFxRateInput(rate: ValuationRateInput): FxRateInput {
  if ("from" in rate) {
    return rate;
  }
  if (rate.method && rate.method !== "direct") {
    throw new FxValidationError(
      "invalid-rate",
      `Derived ${rate.method} ReportingRate cannot be reused as an authoritative FX rate input; supply raw FxRateInput observations or rate.legs instead`,
    );
  }
  return {
    date: rate.date,
    from: rate.currency,
    to: rate.baseCurrency,
    rate: rate.baseUnitsPerUnit,
    ...(rate.sourceUrl ? { source: rate.sourceUrl } : {}),
  };
}

function terminatingDecimal(
  numerator: bigint,
  denominator: bigint,
  maxDecimals: number,
): string | null {
  const factor = 10n ** BigInt(maxDecimals);
  const scaled = numerator * factor;
  if (scaled % denominator !== 0n) return null;
  const quotient = scaled / denominator;
  const digits = quotient.toString().padStart(maxDecimals + 1, "0");
  const whole = digits.slice(0, digits.length - maxDecimals);
  const frac = digits.slice(digits.length - maxDecimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

function formatRationalRate(numerator: bigint, denominator: bigint): string {
  const exact = terminatingDecimal(numerator, denominator, 8);
  if (exact !== null) return exact;

  let decimals = 6;
  if (numerator < denominator) {
    let leadingZeroes = 0;
    let scaled = numerator * 10n;
    while (scaled < denominator) {
      leadingZeroes += 1;
      scaled *= 10n;
    }
    decimals = Math.max(6, leadingZeroes + 4);
  }
  const factor = 10n ** BigInt(decimals);
  const scaledNum = numerator * factor;
  const rounded =
    scaledNum / denominator + ((scaledNum % denominator) * 2n >= denominator ? 1n : 0n);
  const digits = rounded.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

function reportingRateFromResolution(resolution: FxRateResolution): ReportingRate | null {
  if (resolution.method === "identity") return null;
  const sourceUrl =
    resolution.legs.find((leg) => typeof leg.source === "string" && leg.source.length > 0)
      ?.source ?? "";
  const baseUnitsPerUnit =
    resolution.method === "direct" && resolution.legs[0]
      ? resolution.legs[0].rate
      : formatRationalRate(resolution.numerator, resolution.denominator);
  return {
    date: resolution.effectiveDate,
    currency: resolution.from,
    baseCurrency: resolution.to,
    baseUnitsPerUnit,
    sourceUrl,
    method: resolution.method,
    ...(resolution.pivotCurrency ? { pivotCurrency: resolution.pivotCurrency } : {}),
    legs: resolution.legs,
  };
}

function resolveLookupOptions(options?: ValuationOptions): FxLookupOptions {
  return {
    maxAgeDays: options?.maxAgeDays ?? MAX_RATE_AGE_DAYS,
    allowInverse: options?.allowInverse ?? true,
    ...(options?.pivotCurrencies ? { pivotCurrencies: options.pivotCurrencies } : {}),
  };
}

export function valueProfitAndLoss(
  entries: readonly ProfitAndLossEntry[],
  targetCurrency: Currency,
  rates: readonly ValuationRateInput[],
  options?: ValuationOptions,
): ValuedProfitAndLoss {
  const money = (minorUnits: bigint) => serializeMoney(createMoney(minorUnits, targetCurrency));
  money(0n);
  const table = createFxRateTable(rates.map(toFxRateInput));
  const lookupOptions = resolveLookupOptions(options);
  table.lookup(targetCurrency, targetCurrency, "2000-01-01", lookupOptions);

  let income = 0n;
  let expenses = 0n;
  let missingIncome = false;
  let missingExpenses = false;
  let missingCount = 0;

  const valuedEntries = entries.map((entry): ValuedProfitAndLossEntry => {
    if (
      entry.kind !== "invoice" &&
      entry.kind !== "other-income" &&
      entry.kind !== "bank-expense" &&
      entry.kind !== "personal-expense"
    ) {
      throw new TypeError("Unsupported profit and loss entry kind");
    }
    const isIncome = entry.kind === "invoice" || entry.kind === "other-income";
    const amount = deserializeMoney(entry.amount);
    const result = tryConvertMoney(table, amount, targetCurrency, entry.date, lookupOptions);
    const converted = result ? serializeMoney(result.converted) : null;
    const rate = result ? reportingRateFromResolution(result.resolution) : null;

    if (converted === null) {
      missingCount += 1;
      if (isIncome) missingIncome = true;
      else missingExpenses = true;
    } else if (isIncome) {
      income += BigInt(converted.minorUnits);
    } else {
      expenses += BigInt(converted.minorUnits);
    }
    return { ...entry, converted, rate };
  });

  return {
    currency: targetCurrency,
    income: missingIncome ? null : money(income),
    expenses: missingExpenses ? null : money(expenses),
    profit: missingIncome || missingExpenses ? null : money(income - expenses),
    missingCount,
    entries: valuedEntries,
  };
}

export function valueCashBalances(
  balances: readonly { id: string; amount: SerializedMoney }[],
  asOf: string,
  targetCurrency: Currency,
  rates: readonly ValuationRateInput[],
  options?: ValuationOptions,
) {
  parseIsoCalendarDay(asOf, "Valuation date");
  createMoney(0n, targetCurrency);
  const table = createFxRateTable(rates.map(toFxRateInput));
  const lookupOptions = resolveLookupOptions(options);
  table.lookup(targetCurrency, targetCurrency, asOf, lookupOptions);

  const entries = balances.map((balance) => {
    const amount = deserializeMoney(balance.amount);
    if (amount.minorUnits === 0n) {
      return {
        ...balance,
        converted: serializeMoney(createMoney(0n, targetCurrency)),
        rate: null,
      };
    }
    const result = tryConvertMoney(table, amount, targetCurrency, asOf, lookupOptions);
    return {
      ...balance,
      converted: result ? serializeMoney(result.converted) : null,
      rate: result ? reportingRateFromResolution(result.resolution) : null,
    };
  });

  const missingCount = entries.filter((entry) => entry.converted === null).length;
  return {
    currency: targetCurrency,
    total: missingCount
      ? null
      : serializeMoney(
          createMoney(
            entries.reduce((sum, entry) => sum + BigInt(entry.converted?.minorUnits ?? "0"), 0n),
            targetCurrency,
          ),
        ),
    missingCount,
    entries,
  };
}
