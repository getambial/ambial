import { type Currency, type Money, createMoney } from "../money/index.ts";
import {
  type ConvertMoneyOptions,
  type ConvertedMoney,
  assertFxRoundingMode,
  convertMoney,
} from "./convert.ts";
import { FxValidationError } from "./errors.ts";
import type { FxRateTable } from "./rates.ts";

export type RealizedFxPosition = "receivable" | "payable";
export type FxGainLossKind = "gain" | "loss" | "none";

export type RealizedFxInput<C extends Currency = Currency> = {
  /** "receivable": higher settlement value is a gain; "payable": higher settlement value is a loss. */
  position: RealizedFxPosition;
  bookedValue: Money<C>;
  settledValue: Money<C>;
};

export type RealizedFxResult<C extends Currency = Currency> = Readonly<{
  position: RealizedFxPosition;
  bookedValue: Money<C>;
  settledValue: Money<C>;
  /** Positive means FX gain; negative means FX loss. */
  gainLoss: Money<C>;
  kind: FxGainLossKind;
}>;

export type RealizedFxFromTableResult<C extends Currency = Currency> = Readonly<{
  position: RealizedFxPosition;
  booking: ConvertedMoney<C>;
  settlement: ConvertedMoney<C>;
  gainLoss: Money<C>;
  kind: FxGainLossKind;
}>;

export type MonetaryPositionSide = "asset" | "liability";

export type MonetaryPositionInput<F extends Currency = Currency> = {
  id: string;
  side: MonetaryPositionSide;
  /** Signed open balance in the foreign (or functional) currency. */
  foreignBalance: Money;
  /** Signed carrying value currently recorded in the functional currency. */
  carryingValue: Money<F>;
};

export type RevaluedPosition<F extends Currency = Currency> = Readonly<{
  id: string;
  side: MonetaryPositionSide;
  foreignBalance: Money;
  carryingValue: Money<F>;
  revaluedValue: Money<F>;
  /** Positive means unrealized FX gain; negative means unrealized FX loss. */
  gainLoss: Money<F>;
  kind: FxGainLossKind;
  conversion: ConvertedMoney<F>;
}>;

export type UnrealizedFxRevaluationReport<F extends Currency = Currency> = Readonly<{
  asOf: string;
  functionalCurrency: F;
  positions: readonly RevaluedPosition<F>[];
  assetsCarryingValue: Money<F>;
  assetsRevaluedValue: Money<F>;
  liabilitiesCarryingValue: Money<F>;
  liabilitiesRevaluedValue: Money<F>;
  totalGainLoss: Money<F>;
  kind: FxGainLossKind;
}>;

function classifyGainLoss(minorUnits: bigint): FxGainLossKind {
  if (minorUnits > 0n) return "gain";
  if (minorUnits < 0n) return "loss";
  return "none";
}

/**
 * Calculates exact realized FX gain or loss in the functional currency when settling
 * a receivable (asset) or payable (liability).
 */
export function realizedFxGainLoss<C extends Currency>(
  input: RealizedFxInput<C>,
): RealizedFxResult<C> {
  if (input.position !== "receivable" && input.position !== "payable") {
    throw new FxValidationError(
      "invalid-position",
      `Invalid realized FX position: ${String(input.position)}`,
    );
  }
  const booked = createMoney(input.bookedValue.minorUnits, input.bookedValue.currency);
  const settled = createMoney(input.settledValue.minorUnits, input.settledValue.currency);
  if (booked.currency !== settled.currency) {
    throw new FxValidationError(
      "currency-mismatch",
      `Booked value currency ${booked.currency} must match settled value currency ${settled.currency}`,
    );
  }

  const delta =
    input.position === "receivable"
      ? settled.minorUnits - booked.minorUnits
      : booked.minorUnits - settled.minorUnits;

  return Object.freeze({
    position: input.position,
    bookedValue: booked,
    settledValue: settled,
    gainLoss: createMoney(delta, booked.currency),
    kind: classifyGainLoss(delta),
  });
}

/**
 * Calculates realized FX gain or loss directly from a foreign monetary amount, booking date,
 * and settlement date using an `FxRateTable`. Supports partial settlements by passing the
 * foreign amount settled.
 */
export function realizedFxFromTable<F extends Currency>(
  table: FxRateTable,
  input: {
    position: RealizedFxPosition;
    amount: Money;
    functionalCurrency: F;
    bookingDate: string;
    settlementDate: string;
  } & ConvertMoneyOptions,
): RealizedFxFromTableResult<F> {
  if (input.position !== "receivable" && input.position !== "payable") {
    throw new FxValidationError(
      "invalid-position",
      `Invalid realized FX position: ${String(input.position)}`,
    );
  }
  const booking = convertMoney(
    table,
    input.amount,
    input.functionalCurrency,
    input.bookingDate,
    input,
  );
  const settlement = convertMoney(
    table,
    input.amount,
    input.functionalCurrency,
    input.settlementDate,
    input,
  );
  const result = realizedFxGainLoss({
    position: input.position,
    bookedValue: booking.converted,
    settledValue: settlement.converted,
  });

  return Object.freeze({
    position: input.position,
    booking,
    settlement,
    gainLoss: result.gainLoss,
    kind: result.kind,
  });
}

/**
 * Revalues open foreign-currency monetary positions (cash wallets, AR, AP, loans) at a
 * period-end closing date `asOf`, computing exact unrealized FX gain or loss per position
 * and in aggregate.
 */
export function unrealizedFxRevaluation<F extends Currency>(
  table: FxRateTable,
  positions: readonly MonetaryPositionInput<F>[],
  options: {
    asOf: string;
    functionalCurrency: F;
  } & ConvertMoneyOptions,
): UnrealizedFxRevaluationReport<F> {
  // Validate currency, date, rounding, maxAgeDays, and pivotCurrencies upfront even if positions is empty.
  assertFxRoundingMode(options.rounding ?? "half-away-from-zero");
  table.lookup(options.functionalCurrency, options.functionalCurrency, options.asOf, options);

  const seenIds = new Set<string>();
  const revalued: RevaluedPosition<F>[] = [];
  let assetsCarrying = 0n;
  let assetsRevalued = 0n;
  let liabilitiesCarrying = 0n;
  let liabilitiesRevalued = 0n;
  let totalGainLoss = 0n;

  for (const pos of positions) {
    const id = typeof pos.id === "string" ? pos.id.trim() : "";
    if (!id) {
      throw new FxValidationError("empty-position-id", "Position id must be non-empty");
    }
    if (seenIds.has(id)) {
      throw new FxValidationError("duplicate-position-id", `Duplicate position id: ${id}`);
    }
    seenIds.add(id);

    if (pos.side !== "asset" && pos.side !== "liability") {
      throw new FxValidationError(
        "invalid-position",
        `Invalid monetary position side for ${id}: ${String(pos.side)}`,
      );
    }

    const carrying = createMoney(pos.carryingValue.minorUnits, pos.carryingValue.currency);
    if (carrying.currency !== options.functionalCurrency) {
      throw new FxValidationError(
        "currency-mismatch",
        `Position ${id} carrying currency ${carrying.currency} does not match functional currency ${options.functionalCurrency}`,
      );
    }

    const conversion = convertMoney(
      table,
      pos.foreignBalance,
      options.functionalCurrency,
      options.asOf,
      options,
    );

    const delta = conversion.converted.minorUnits - carrying.minorUnits;
    const gainLossMinor = pos.side === "asset" ? delta : -delta;

    if (pos.side === "asset") {
      assetsCarrying += carrying.minorUnits;
      assetsRevalued += conversion.converted.minorUnits;
    } else {
      liabilitiesCarrying += carrying.minorUnits;
      liabilitiesRevalued += conversion.converted.minorUnits;
    }
    totalGainLoss += gainLossMinor;

    revalued.push(
      Object.freeze({
        id,
        side: pos.side,
        foreignBalance: conversion.original,
        carryingValue: carrying,
        revaluedValue: conversion.converted,
        gainLoss: createMoney(gainLossMinor, options.functionalCurrency),
        kind: classifyGainLoss(gainLossMinor),
        conversion,
      }),
    );
  }

  return Object.freeze({
    asOf: options.asOf,
    functionalCurrency: options.functionalCurrency,
    positions: Object.freeze(revalued),
    assetsCarryingValue: createMoney(assetsCarrying, options.functionalCurrency),
    assetsRevaluedValue: createMoney(assetsRevalued, options.functionalCurrency),
    liabilitiesCarryingValue: createMoney(liabilitiesCarrying, options.functionalCurrency),
    liabilitiesRevaluedValue: createMoney(liabilitiesRevalued, options.functionalCurrency),
    totalGainLoss: createMoney(totalGainLoss, options.functionalCurrency),
    kind: classifyGainLoss(totalGainLoss),
  });
}
