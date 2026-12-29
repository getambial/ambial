import {
  type Currency,
  createMoney,
  currencyDecimals,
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
  baseUnitsPerUnit: string;
  sourceUrl: string;
};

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

type ParsedRate = { rate: ReportingRate; numerator: bigint; denominator: bigint };

export const MAX_RATE_AGE_DAYS = 7;

export function valueProfitAndLoss(
  entries: readonly ProfitAndLossEntry[],
  targetCurrency: Currency,
  rates: readonly ReportingRate[],
): ValuedProfitAndLoss {
  const money = (minorUnits: bigint) => serializeMoney(createMoney(minorUnits, targetCurrency));
  money(0n);
  const indexedRates = indexRates(rates);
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
    const { converted, rate } = valueAmount(entry.amount, entry.date, targetCurrency, indexedRates);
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
  rates: readonly ReportingRate[],
) {
  calendarDay(asOf);
  createMoney(0n, targetCurrency);
  const indexedRates = indexRates(rates);
  const entries = balances.map((balance) => ({
    ...balance,
    ...(deserializeMoney(balance.amount).minorUnits === 0n
      ? { converted: serializeMoney(createMoney(0n, targetCurrency)), rate: null }
      : valueAmount(balance.amount, asOf, targetCurrency, indexedRates)),
  }));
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

function valueAmount(
  source: SerializedMoney,
  date: string,
  targetCurrency: Currency,
  rates: ReturnType<typeof indexRates>,
) {
  const day = calendarDay(date);
  const amount = deserializeMoney(source);
  const rate =
    amount.currency === targetCurrency
      ? null
      : latestRate(rates.get(rateKey(amount.currency, targetCurrency)), day);
  const decimalDiff = currencyDecimals(targetCurrency) - currencyDecimals(amount.currency);
  const numeratorScale = decimalDiff > 0 ? 10n ** BigInt(decimalDiff) : 1n;
  const denominatorScale = decimalDiff < 0 ? 10n ** BigInt(-decimalDiff) : 1n;
  const converted =
    amount.currency === targetCurrency
      ? serializeMoney(createMoney(amount.minorUnits, targetCurrency))
      : rate
        ? serializeMoney(
            createMoney(
              roundRatio(
                amount.minorUnits * rate.numerator * numeratorScale,
                rate.denominator * denominatorScale,
              ),
              targetCurrency,
            ),
          )
        : null;
  return { converted, rate: rate?.rate ?? null };
}

function indexRates(rates: readonly ReportingRate[]) {
  const indexed = new Map<string, Map<number, ParsedRate>>();
  for (const rate of rates) {
    const day = calendarDay(rate.date);
    createMoney(0n, rate.currency);
    createMoney(0n, rate.baseCurrency);
    const decimal =
      typeof rate.baseUnitsPerUnit === "string"
        ? /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(rate.baseUnitsPerUnit)
        : null;
    if (!decimal || decimal[0] !== rate.baseUnitsPerUnit) {
      throw new TypeError("Reporting rate baseUnitsPerUnit must be a positive decimal string");
    }
    const numerator = BigInt(`${decimal[1]}${decimal[2] ?? ""}`);
    if (numerator <= 0n) {
      throw new RangeError("Reporting rate baseUnitsPerUnit must be positive");
    }
    const key = rateKey(rate.currency, rate.baseCurrency);
    const observations = indexed.get(key) ?? new Map<number, ParsedRate>();
    if (observations.has(day)) {
      throw new TypeError("Reporting rates must be unique per date, currency and base currency");
    }
    observations.set(day, {
      rate,
      numerator,
      denominator: 10n ** BigInt(decimal[2]?.length ?? 0),
    });
    indexed.set(key, observations);
  }
  return indexed;
}

function latestRate(observations: Map<number, ParsedRate> | undefined, day: number) {
  if (observations) {
    for (let age = 0; age <= MAX_RATE_AGE_DAYS; age++) {
      const rate = observations.get(day - age);
      if (rate) return rate;
    }
  }
  return null;
}

function rateKey(currency: Currency, baseCurrency: Currency) {
  return `${currency}:${baseCurrency}`;
}

function calendarDay(date: string) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new TypeError("Reporting date must be a calendar date using YYYY-MM-DD");
  }
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new TypeError("Reporting date must be a valid calendar date");
  }
  return parsed.getTime() / 86_400_000;
}

// Exact integer half-away-from-zero rounding for currency conversion ratios.
function roundRatio(numerator: bigint, denominator: bigint) {
  const magnitude = numerator < 0n ? -numerator : numerator;
  const rounded =
    magnitude / denominator + ((magnitude % denominator) * 2n >= denominator ? 1n : 0n);
  return numerator < 0n ? -rounded : rounded;
}
