import {
  type Currency,
  type Money,
  type RoundingMode,
  createMoney,
  divideWithRounding,
  isRoundingMode,
  zeroMoney,
} from "../money/index.ts";
import { TaxValidationError } from "./errors.ts";
import { type TaxRate, createTaxRate, parseTaxPercentage } from "./rates.ts";

export type TaxMode = "exclusive" | "inclusive";
export type TaxRoundingStrategy = "per-line" | "per-rate";

export type LineTaxInput<C extends Currency = Currency> = {
  amount: Money<C>;
  rate: TaxRate;
  mode?: TaxMode;
  rounding?: RoundingMode;
};

export type LineTaxResult<C extends Currency = Currency> = Readonly<{
  rate: TaxRate;
  mode: TaxMode;
  net: Money<C>;
  tax: Money<C>;
  gross: Money<C>;
  reverseChargeTax: Money<C>;
}>;

export type DocumentTaxLineInput<C extends Currency = Currency> = {
  id: string;
  amount: Money<C>;
  rate: TaxRate;
};

export type DocumentTaxLineResult<C extends Currency = Currency> = Readonly<{
  id: string;
  rate: TaxRate;
  mode: TaxMode;
  net: Money<C>;
  tax: Money<C>;
  gross: Money<C>;
  reverseChargeTax: Money<C>;
}>;

export type TaxRateGroupSummary<C extends Currency = Currency> = Readonly<{
  rate: TaxRate;
  net: Money<C>;
  tax: Money<C>;
  gross: Money<C>;
  reverseChargeTax: Money<C>;
}>;

export type DocumentTaxResult<C extends Currency = Currency> = Readonly<{
  currency: C;
  mode: TaxMode;
  roundingStrategy: TaxRoundingStrategy;
  /** Per-line calculations. In `per-rate` mode, `byRate` and `total*` reflect group rounding and may differ from `sum(lines)` by rounding pennies. */
  lines: readonly DocumentTaxLineResult<C>[];
  byRate: readonly TaxRateGroupSummary<C>[];
  totalNet: Money<C>;
  totalTax: Money<C>;
  totalGross: Money<C>;
  totalReverseChargeTax: Money<C>;
}>;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertTaxMode(mode: unknown): asserts mode is TaxMode {
  if (mode !== "exclusive" && mode !== "inclusive") {
    throw new TaxValidationError("invalid-tax-mode", `Invalid tax mode: ${String(mode)}`);
  }
}

function assertRoundingStrategy(strategy: unknown): asserts strategy is TaxRoundingStrategy {
  if (strategy !== "per-line" && strategy !== "per-rate") {
    throw new TaxValidationError(
      "invalid-rounding-strategy",
      `Invalid rounding strategy: ${String(strategy)}`,
    );
  }
}

function assertRoundingMode(mode: unknown): asserts mode is RoundingMode {
  if (!isRoundingMode(mode)) {
    throw new TaxValidationError(
      "invalid-rounding-mode",
      `Unsupported rounding mode: ${String(mode)}`,
    );
  }
}

function ratesConflict(a: TaxRate, b: TaxRate): boolean {
  return (
    a.code !== b.code ||
    a.name !== b.name ||
    a.percentage !== b.percentage ||
    a.treatment !== b.treatment ||
    a.recoverable !== b.recoverable
  );
}

function computeMinorUnitsTax(
  minorUnits: bigint,
  rate: TaxRate,
  mode: TaxMode,
  rounding: RoundingMode,
): { net: bigint; tax: bigint; gross: bigint; reverseChargeTax: bigint } {
  const { numerator, denominator } = parseTaxPercentage(rate.percentage);

  // Under reverse charge, the supplier charges 0 tax on the document; the buyer self-assesses
  // notional output and input tax on the net amount.
  if (rate.treatment === "reverse-charge") {
    const reverseChargeTax =
      numerator === 0n ? 0n : divideWithRounding(minorUnits * numerator, denominator, rounding);
    return { net: minorUnits, tax: 0n, gross: minorUnits, reverseChargeTax };
  }

  if (numerator === 0n) {
    return { net: minorUnits, tax: 0n, gross: minorUnits, reverseChargeTax: 0n };
  }

  if (mode === "exclusive") {
    const tax = divideWithRounding(minorUnits * numerator, denominator, rounding);
    return { net: minorUnits, tax, gross: minorUnits + tax, reverseChargeTax: 0n };
  }

  // Tax-inclusive: extract tax using exact tax fraction r / (1 + r) so net + tax === gross always.
  const tax = divideWithRounding(minorUnits * numerator, denominator + numerator, rounding);
  return { net: minorUnits - tax, tax, gross: minorUnits, reverseChargeTax: 0n };
}

/**
 * Calculates exact net, tax, gross, and reverse-charge tax for a single monetary line.
 * Preserves the invariant `net + tax === gross` for all tax modes and rounding modes.
 */
export function calculateLineTax<C extends Currency>(input: LineTaxInput<C>): LineTaxResult<C> {
  const amount = createMoney(input.amount.minorUnits, input.amount.currency);
  const rate = createTaxRate(input.rate);
  const mode = input.mode ?? "exclusive";
  const rounding = input.rounding ?? "half-away-from-zero";
  assertTaxMode(mode);
  assertRoundingMode(rounding);

  const computed = computeMinorUnitsTax(amount.minorUnits, rate, mode, rounding);
  return Object.freeze({
    rate,
    mode,
    net: createMoney(computed.net, amount.currency),
    tax: createMoney(computed.tax, amount.currency),
    gross: createMoney(computed.gross, amount.currency),
    reverseChargeTax: createMoney(computed.reverseChargeTax, amount.currency),
  });
}

/**
 * Calculates tax across a multi-line document in a single currency.
 * Supports both `per-line` rounding and `per-rate` group rounding (where tax is rounded
 * once on the combined total of all lines sharing a tax rate).
 */
export function calculateDocumentTax<C extends Currency>(input: {
  currency: C;
  lines: readonly DocumentTaxLineInput<C>[];
  mode?: TaxMode;
  roundingStrategy?: TaxRoundingStrategy;
  rounding?: RoundingMode;
}): DocumentTaxResult<C> {
  const zero = zeroMoney(input.currency);
  const mode = input.mode ?? "exclusive";
  const roundingStrategy = input.roundingStrategy ?? "per-line";
  const rounding = input.rounding ?? "half-away-from-zero";
  assertTaxMode(mode);
  assertRoundingStrategy(roundingStrategy);
  assertRoundingMode(rounding);

  const seenIds = new Set<string>();
  const lineResults: DocumentTaxLineResult<C>[] = [];
  const grouped = new Map<
    string,
    {
      rate: TaxRate;
      rawAmountSum: bigint;
      lineNetSum: bigint;
      lineTaxSum: bigint;
      lineGrossSum: bigint;
      lineReverseChargeSum: bigint;
    }
  >();

  for (const line of input.lines) {
    const id = typeof line.id === "string" ? line.id.trim() : "";
    if (!id) {
      throw new TaxValidationError("empty-entry-id", "Document tax line id must be non-empty");
    }
    if (seenIds.has(id)) {
      throw new TaxValidationError("duplicate-entry-id", `Duplicate document tax line id: ${id}`);
    }
    seenIds.add(id);

    const amount = createMoney(line.amount.minorUnits, line.amount.currency);
    if (amount.currency !== input.currency) {
      throw new TaxValidationError(
        "currency-mismatch",
        `Document line ${id} currency ${amount.currency} does not match document currency ${input.currency}`,
      );
    }

    const rate = createTaxRate(line.rate);
    const existing = grouped.get(rate.id);
    if (existing && ratesConflict(existing.rate, rate)) {
      throw new TaxValidationError(
        "duplicate-tax-rate-id",
        `Conflicting tax rate definitions for id: ${rate.id}`,
      );
    }

    const computed = computeMinorUnitsTax(amount.minorUnits, rate, mode, rounding);
    lineResults.push(
      Object.freeze({
        id,
        rate,
        mode,
        net: createMoney(computed.net, input.currency),
        tax: createMoney(computed.tax, input.currency),
        gross: createMoney(computed.gross, input.currency),
        reverseChargeTax: createMoney(computed.reverseChargeTax, input.currency),
      }),
    );

    if (existing) {
      existing.rawAmountSum += amount.minorUnits;
      existing.lineNetSum += computed.net;
      existing.lineTaxSum += computed.tax;
      existing.lineGrossSum += computed.gross;
      existing.lineReverseChargeSum += computed.reverseChargeTax;
    } else {
      grouped.set(rate.id, {
        rate,
        rawAmountSum: amount.minorUnits,
        lineNetSum: computed.net,
        lineTaxSum: computed.tax,
        lineGrossSum: computed.gross,
        lineReverseChargeSum: computed.reverseChargeTax,
      });
    }
  }

  const byRate: TaxRateGroupSummary<C>[] = [];
  let totalNet = 0n;
  let totalTax = 0n;
  let totalGross = 0n;
  let totalReverseChargeTax = 0n;

  const sortedGroups = [...grouped.values()].sort(
    (a, b) => compareAscii(a.rate.code, b.rate.code) || compareAscii(a.rate.id, b.rate.id),
  );

  for (const group of sortedGroups) {
    const summary =
      roundingStrategy === "per-line"
        ? {
            net: group.lineNetSum,
            tax: group.lineTaxSum,
            gross: group.lineGrossSum,
            reverseChargeTax: group.lineReverseChargeSum,
          }
        : computeMinorUnitsTax(group.rawAmountSum, group.rate, mode, rounding);

    totalNet += summary.net;
    totalTax += summary.tax;
    totalGross += summary.gross;
    totalReverseChargeTax += summary.reverseChargeTax;

    byRate.push(
      Object.freeze({
        rate: group.rate,
        net: createMoney(summary.net, input.currency),
        tax: createMoney(summary.tax, input.currency),
        gross: createMoney(summary.gross, input.currency),
        reverseChargeTax: createMoney(summary.reverseChargeTax, input.currency),
      }),
    );
  }

  return Object.freeze({
    currency: zero.currency,
    mode,
    roundingStrategy,
    lines: Object.freeze(lineResults),
    byRate: Object.freeze(byRate),
    totalNet: createMoney(totalNet, input.currency),
    totalTax: createMoney(totalTax, input.currency),
    totalGross: createMoney(totalGross, input.currency),
    totalReverseChargeTax: createMoney(totalReverseChargeTax, input.currency),
  });
}
