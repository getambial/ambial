import { type Currency, type Money, createMoney } from "../money/index.ts";
import { TaxValidationError } from "./errors.ts";
import { type TaxRate, createTaxRate } from "./rates.ts";

export type TaxDirection = "sale" | "purchase";

export type TaxPeriod = Readonly<{
  from: string;
  to: string;
}>;

export type TaxPeriodEntry = {
  id: string;
  date: string;
  direction: TaxDirection;
  rate: TaxRate;
  net: Money;
  tax: Money;
  /** Optional notional reverse-charge tax (must match net currency when supplied). */
  reverseChargeTax?: Money;
  /** Optional override for whether purchase input tax is recoverable (defaults to rate.recoverable). */
  recoverable?: boolean;
};

export type TaxPeriodRateBreakdown = Readonly<{
  direction: TaxDirection;
  rate: TaxRate;
  net: Money;
  tax: Money;
  reverseChargeTax: Money;
  recoverableTax: Money;
  nonRecoverableTax: Money;
}>;

export type CurrencyTaxPeriodSummary = Readonly<{
  currency: Currency;
  /** Net sales within tax scope (excludes outside-scope entries). */
  salesNet: Money;
  outputTax: Money;
  /** Net purchases within tax scope (excludes outside-scope entries). */
  purchasesNet: Money;
  inputTax: Money;
  recoverableInputTax: Money;
  nonRecoverableInputTax: Money;
  reverseChargeSalesNet: Money;
  reverseChargePurchasesNet: Money;
  /** Self-assessed notional tax on reverse-charge purchases (reflected in outputTax and inputTax). */
  reverseChargeTax: Money;
  outsideScopeSalesNet: Money;
  outsideScopePurchasesNet: Money;
  /** Positive means tax owed to authority; negative means tax reclaimable. */
  netTaxPayable: Money;
  byRate: readonly TaxPeriodRateBreakdown[];
}>;

export type TaxPeriodSummary = Readonly<{
  period: TaxPeriod;
  byCurrency: readonly CurrencyTaxPeriodSummary[];
}>;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertIsoCalendarDate(value: string, label: string): void {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TaxValidationError("invalid-date", `${label} must be a valid YYYY-MM-DD date`);
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new TaxValidationError("invalid-date", `${label} must be a valid YYYY-MM-DD date`);
  }
}

/**
 * Aggregates sales and purchase tax entries within an inclusive period `[from, to]` per currency.
 * Purchase reverse-charge entries contribute their notional tax to output tax and (when
 * recoverable) to recoverable input tax, leaving country packs to map totals into local return boxes.
 */
export function summarizeTaxPeriod(
  entries: readonly TaxPeriodEntry[],
  period: TaxPeriod,
): TaxPeriodSummary {
  assertIsoCalendarDate(period.from, "Period start");
  assertIsoCalendarDate(period.to, "Period end");
  if (period.from > period.to) {
    throw new TaxValidationError(
      "invalid-period",
      `Period start ${period.from} must be on or before ${period.to}`,
    );
  }

  const seenIds = new Set<string>();
  const ratesById = new Map<string, TaxRate>();
  const byCurrency = new Map<
    Currency,
    {
      salesNet: bigint;
      outputTax: bigint;
      purchasesNet: bigint;
      inputTax: bigint;
      recoverableInputTax: bigint;
      nonRecoverableInputTax: bigint;
      reverseChargeSalesNet: bigint;
      reverseChargePurchasesNet: bigint;
      reverseChargeTax: bigint;
      outsideScopeSalesNet: bigint;
      outsideScopePurchasesNet: bigint;
      rates: Map<
        string,
        {
          direction: TaxDirection;
          rate: TaxRate;
          net: bigint;
          tax: bigint;
          reverseChargeTax: bigint;
          recoverableTax: bigint;
          nonRecoverableTax: bigint;
        }
      >;
    }
  >();

  for (const entry of entries) {
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) {
      throw new TaxValidationError("empty-entry-id", "Tax period entry id must be non-empty");
    }
    if (seenIds.has(id)) {
      throw new TaxValidationError("duplicate-entry-id", `Duplicate tax period entry id: ${id}`);
    }
    seenIds.add(id);

    assertIsoCalendarDate(entry.date, `Entry ${id} date`);
    if (entry.direction !== "sale" && entry.direction !== "purchase") {
      throw new TaxValidationError(
        "invalid-direction",
        `Invalid tax entry direction for ${id}: ${String(entry.direction)}`,
      );
    }
    if (entry.recoverable !== undefined && typeof entry.recoverable !== "boolean") {
      throw new TaxValidationError(
        "invalid-tax-treatment",
        `Recoverable override for entry ${id} must be a boolean`,
      );
    }

    const rate = createTaxRate(entry.rate);
    const knownRate = ratesById.get(rate.id);
    if (
      knownRate &&
      (knownRate.code !== rate.code ||
        knownRate.name !== rate.name ||
        knownRate.percentage !== rate.percentage ||
        knownRate.treatment !== rate.treatment ||
        knownRate.recoverable !== rate.recoverable)
    ) {
      throw new TaxValidationError(
        "duplicate-tax-rate-id",
        `Conflicting tax rate definitions for id: ${rate.id}`,
      );
    }
    ratesById.set(rate.id, rate);
    const net = createMoney(entry.net.minorUnits, entry.net.currency);
    const tax = createMoney(entry.tax.minorUnits, entry.tax.currency);
    if (tax.currency !== net.currency) {
      throw new TaxValidationError(
        "currency-mismatch",
        `Entry ${id} tax currency ${tax.currency} does not match net currency ${net.currency}`,
      );
    }
    const reverseCharge =
      entry.reverseChargeTax !== undefined
        ? createMoney(entry.reverseChargeTax.minorUnits, entry.reverseChargeTax.currency)
        : createMoney(0n, net.currency);
    if (reverseCharge.currency !== net.currency) {
      throw new TaxValidationError(
        "currency-mismatch",
        `Entry ${id} reverse-charge currency ${reverseCharge.currency} does not match net currency ${net.currency}`,
      );
    }
    if (rate.treatment !== "reverse-charge" && reverseCharge.minorUnits !== 0n) {
      throw new TaxValidationError(
        "invalid-tax-treatment",
        `Entry ${id} cannot carry reverseChargeTax with ${rate.treatment} treatment`,
      );
    }
    if (rate.treatment === "reverse-charge" && tax.minorUnits !== 0n) {
      throw new TaxValidationError(
        "invalid-tax-treatment",
        `Entry ${id} with reverse-charge treatment must have zero cash tax (use reverseChargeTax)`,
      );
    }
    if (
      (rate.treatment === "zero" ||
        rate.treatment === "exempt" ||
        rate.treatment === "outside-scope") &&
      tax.minorUnits !== 0n
    ) {
      throw new TaxValidationError(
        "invalid-tax-treatment",
        `Entry ${id} with ${rate.treatment} treatment must have zero tax`,
      );
    }

    if (entry.date < period.from || entry.date > period.to) continue;

    let bucket = byCurrency.get(net.currency);
    if (!bucket) {
      bucket = {
        salesNet: 0n,
        outputTax: 0n,
        purchasesNet: 0n,
        inputTax: 0n,
        recoverableInputTax: 0n,
        nonRecoverableInputTax: 0n,
        reverseChargeSalesNet: 0n,
        reverseChargePurchasesNet: 0n,
        reverseChargeTax: 0n,
        outsideScopeSalesNet: 0n,
        outsideScopePurchasesNet: 0n,
        rates: new Map(),
      };
      byCurrency.set(net.currency, bucket);
    }

    const rateKey = `${entry.direction}:${rate.id}`;
    let rateBucket = bucket.rates.get(rateKey);
    if (!rateBucket) {
      rateBucket = {
        direction: entry.direction,
        rate,
        net: 0n,
        tax: 0n,
        reverseChargeTax: 0n,
        recoverableTax: 0n,
        nonRecoverableTax: 0n,
      };
      bucket.rates.set(rateKey, rateBucket);
    }

    rateBucket.net += net.minorUnits;
    rateBucket.tax += tax.minorUnits;
    rateBucket.reverseChargeTax += reverseCharge.minorUnits;

    if (entry.direction === "sale") {
      if (rate.treatment === "outside-scope") {
        bucket.outsideScopeSalesNet += net.minorUnits;
      } else {
        bucket.salesNet += net.minorUnits;
        bucket.outputTax += tax.minorUnits;
        if (rate.treatment === "reverse-charge") {
          bucket.reverseChargeSalesNet += net.minorUnits;
        }
      }
    } else if (rate.treatment === "outside-scope") {
      bucket.outsideScopePurchasesNet += net.minorUnits;
    } else {
      bucket.purchasesNet += net.minorUnits;
      const effectiveInputTax = tax.minorUnits + reverseCharge.minorUnits;
      const isRecoverable = entry.recoverable !== undefined ? entry.recoverable : rate.recoverable;
      bucket.inputTax += effectiveInputTax;
      if (isRecoverable) {
        bucket.recoverableInputTax += effectiveInputTax;
        rateBucket.recoverableTax += effectiveInputTax;
      } else {
        bucket.nonRecoverableInputTax += effectiveInputTax;
        rateBucket.nonRecoverableTax += effectiveInputTax;
      }
      if (rate.treatment === "reverse-charge") {
        bucket.reverseChargePurchasesNet += net.minorUnits;
        bucket.reverseChargeTax += reverseCharge.minorUnits;
        bucket.outputTax += reverseCharge.minorUnits;
      }
    }
  }

  const currencies = [...byCurrency.keys()].sort(compareAscii);
  return Object.freeze({
    period: Object.freeze({ from: period.from, to: period.to }),
    byCurrency: Object.freeze(
      currencies.map((currency) => {
        const bucket = byCurrency.get(currency);
        if (!bucket) throw new Error(`Missing bucket for ${currency}`);
        const byRate = [...bucket.rates.values()]
          .sort(
            (a, b) =>
              compareAscii(a.direction, b.direction) ||
              compareAscii(a.rate.code, b.rate.code) ||
              compareAscii(a.rate.id, b.rate.id),
          )
          .map((item) =>
            Object.freeze({
              direction: item.direction,
              rate: item.rate,
              net: createMoney(item.net, currency),
              tax: createMoney(item.tax, currency),
              reverseChargeTax: createMoney(item.reverseChargeTax, currency),
              recoverableTax: createMoney(item.recoverableTax, currency),
              nonRecoverableTax: createMoney(item.nonRecoverableTax, currency),
            }),
          );
        return Object.freeze({
          currency,
          salesNet: createMoney(bucket.salesNet, currency),
          outputTax: createMoney(bucket.outputTax, currency),
          purchasesNet: createMoney(bucket.purchasesNet, currency),
          inputTax: createMoney(bucket.inputTax, currency),
          recoverableInputTax: createMoney(bucket.recoverableInputTax, currency),
          nonRecoverableInputTax: createMoney(bucket.nonRecoverableInputTax, currency),
          reverseChargeSalesNet: createMoney(bucket.reverseChargeSalesNet, currency),
          reverseChargePurchasesNet: createMoney(bucket.reverseChargePurchasesNet, currency),
          reverseChargeTax: createMoney(bucket.reverseChargeTax, currency),
          outsideScopeSalesNet: createMoney(bucket.outsideScopeSalesNet, currency),
          outsideScopePurchasesNet: createMoney(bucket.outsideScopePurchasesNet, currency),
          netTaxPayable: createMoney(bucket.outputTax - bucket.recoverableInputTax, currency),
          byRate: Object.freeze(byRate),
        });
      }),
    ),
  });
}
