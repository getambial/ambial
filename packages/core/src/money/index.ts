import {
  type Currency,
  type CurrencyCode,
  type CurrencySpec,
  ISO_CURRENCIES,
  currencies,
  currencyDecimals,
  currencySymbols,
  isCurrency,
} from "./currencies.ts";

export {
  type Currency,
  type CurrencyCode,
  type CurrencySpec,
  ISO_CURRENCIES,
  currencies,
  currencyDecimals,
  currencySymbols,
  isCurrency,
};

export type MoneyInputErrorCode = "decimal-type" | "decimal-format";

export class MoneyInputError extends TypeError {
  constructor(
    public readonly code: MoneyInputErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type Money<C extends Currency = Currency> = Readonly<{
  currency: C;
  minorUnits: bigint;
}>;

export type SerializedMoney<C extends Currency = Currency> = Readonly<{
  currency: C;
  minorUnits: string;
}>;

export const roundingModes = [
  "half-away-from-zero",
  "half-even",
  "floor",
  "ceil",
  "trunc",
] as const;

export type RoundingMode = (typeof roundingModes)[number];

const validRoundingModes = new Set<string>(roundingModes);

export function isRoundingMode(value: unknown): value is RoundingMode {
  return typeof value === "string" && validRoundingModes.has(value);
}

function assertCurrency(value: unknown): asserts value is Currency {
  if (!isCurrency(value)) {
    throw new TypeError(`Unsupported ISO 4217 currency: ${String(value)}`);
  }
}

function assertSameCurrency<C extends Currency>(first: Money<C>, second: Money<C>, verb: string) {
  if (first.currency !== second.currency) {
    throw new TypeError(
      `Cannot ${verb} ${second.currency} and ${first.currency} without a valuation`,
    );
  }
}

function scaleFactor(decimals: 0 | 2 | 3): bigint {
  return decimals === 0 ? 1n : decimals === 2 ? 100n : 1000n;
}

export function createMoney<C extends Currency>(minorUnits: bigint, currency: C): Money<C> {
  assertCurrency(currency);
  if (typeof minorUnits !== "bigint") {
    throw new TypeError("Minor units must be a bigint");
  }
  return Object.freeze({ currency, minorUnits });
}

export function zeroMoney<C extends Currency>(currency: C): Money<C> {
  return createMoney(0n, currency);
}

export function parseMoney<C extends Currency>(decimal: string, currency: C): Money<C> {
  assertCurrency(currency);
  if (typeof decimal !== "string") {
    throw new MoneyInputError("decimal-type", "Amount must be a decimal string");
  }

  const decimals = currencyDecimals(currency);
  const pattern =
    decimals === 0
      ? /^(-?)(0|[1-9]\d*)$/
      : new RegExp(`^(-?)(0|[1-9]\\d*)(?:\\.(\\d{1,${decimals}}))?$`);
  const match = pattern.exec(decimal);
  if (!match || match[0] !== decimal) {
    const detail =
      decimals === 0
        ? "Amount must be an integer string for zero-decimal currencies"
        : decimals === 2
          ? "Amount must be a decimal string with at most two fractional digits"
          : "Amount must be a decimal string with at most three fractional digits";
    throw new MoneyInputError("decimal-format", detail);
  }

  const whole = match[2];
  if (whole === undefined) {
    throw new TypeError("Amount must contain a whole part");
  }
  const fraction = decimals === 0 ? 0n : BigInt((match[3] ?? "").padEnd(decimals, "0"));
  const magnitude = BigInt(whole) * scaleFactor(decimals) + fraction;
  const signed = match[1] === "-" ? -magnitude : magnitude;
  return createMoney(signed === 0n ? 0n : signed, currency);
}

export function serializeMoney<C extends Currency>(money: Money<C>): SerializedMoney<C> {
  const validated = createMoney(money.minorUnits, money.currency);
  return { currency: validated.currency, minorUnits: validated.minorUnits.toString() };
}

export function deserializeMoney(value: unknown): Money {
  if (
    typeof value !== "object" ||
    value === null ||
    !("currency" in value) ||
    !("minorUnits" in value)
  ) {
    throw new TypeError("Money must contain currency and minorUnits");
  }

  assertCurrency(value.currency);
  if (
    typeof value.minorUnits !== "string" ||
    /^(?:0|-?[1-9]\d*)$/.exec(value.minorUnits)?.[0] !== value.minorUnits
  ) {
    throw new TypeError("Serialized minor units must be a canonical integer string");
  }

  return createMoney(BigInt(value.minorUnits), value.currency);
}

/**
 * Adds amounts of one currency exactly. Unlike currencies need an explicit valuation first,
 * so mixing them throws instead of producing a meaningless total.
 */
export function addMoney<C extends Currency>(
  first: Money<C>,
  ...rest: readonly Money<C>[]
): Money<C> {
  const base = createMoney(first.minorUnits, first.currency);
  let total = base.minorUnits;
  for (const amount of rest) {
    const validated = createMoney(amount.minorUnits, amount.currency);
    if (validated.currency !== base.currency) {
      throw new TypeError(
        `Cannot add ${validated.currency} to ${base.currency} without a valuation`,
      );
    }
    total += validated.minorUnits;
  }
  return createMoney(total, base.currency);
}

export function subtractMoney<C extends Currency>(first: Money<C>, second: Money<C>): Money<C> {
  const left = createMoney(first.minorUnits, first.currency);
  const right = createMoney(second.minorUnits, second.currency);
  assertSameCurrency(left, right, "subtract");
  return createMoney(left.minorUnits - right.minorUnits, left.currency);
}

export function negateMoney<C extends Currency>(money: Money<C>): Money<C> {
  const validated = createMoney(money.minorUnits, money.currency);
  return createMoney(validated.minorUnits === 0n ? 0n : -validated.minorUnits, validated.currency);
}

export function absMoney<C extends Currency>(money: Money<C>): Money<C> {
  const validated = createMoney(money.minorUnits, money.currency);
  return createMoney(
    validated.minorUnits < 0n ? -validated.minorUnits : validated.minorUnits,
    validated.currency,
  );
}

export function isZeroMoney(money: Money): boolean {
  return createMoney(money.minorUnits, money.currency).minorUnits === 0n;
}

export function isPositiveMoney(money: Money): boolean {
  return createMoney(money.minorUnits, money.currency).minorUnits > 0n;
}

export function isNegativeMoney(money: Money): boolean {
  return createMoney(money.minorUnits, money.currency).minorUnits < 0n;
}

export function compareMoney<C extends Currency>(first: Money<C>, second: Money<C>): -1 | 0 | 1 {
  const left = createMoney(first.minorUnits, first.currency);
  const right = createMoney(second.minorUnits, second.currency);
  assertSameCurrency(left, right, "compare");
  if (left.minorUnits < right.minorUnits) return -1;
  if (left.minorUnits > right.minorUnits) return 1;
  return 0;
}

/**
 * Exact integer division of `numerator / denominator` (`denominator > 0n`) using an explicit
 * rounding mode, without ever passing through floating-point numbers.
 */
export function divideWithRounding(
  numerator: bigint,
  denominator: bigint,
  mode: RoundingMode,
): bigint {
  if (!isRoundingMode(mode)) {
    throw new TypeError(`Unsupported rounding mode: ${String(mode)}`);
  }
  if (denominator <= 0n) throw new RangeError("Denominator must be positive");
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;

  const negative = numerator < 0n;
  const absRem = negative ? -remainder : remainder;
  const twiceRem = absRem * 2n;

  switch (mode) {
    case "trunc":
      return quotient;
    case "floor":
      return negative ? quotient - 1n : quotient;
    case "ceil":
      return negative ? quotient : quotient + 1n;
    case "half-away-from-zero":
      if (twiceRem < denominator) return quotient;
      return negative ? quotient - 1n : quotient + 1n;
    case "half-even": {
      if (twiceRem < denominator) return quotient;
      if (twiceRem > denominator) return negative ? quotient - 1n : quotient + 1n;
      const isOdd = (quotient < 0n ? -quotient : quotient) % 2n === 1n;
      if (!isOdd) return quotient;
      return negative ? quotient - 1n : quotient + 1n;
    }
  }
}

function expandScientificNumber(value: number): string {
  const raw = value.toString();
  if (!/[eE]/.test(raw)) return raw;
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(raw);
  if (!match) return "";
  const sign = match[1] ?? "";
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? "";
  const exp = Number(match[4]);
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${"0".repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${"0".repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

function parseExactFactor(factor: string | number | bigint): {
  numerator: bigint;
  denominator: bigint;
} {
  if (typeof factor === "bigint") return { numerator: factor, denominator: 1n };
  const text =
    typeof factor === "number"
      ? Number.isFinite(factor)
        ? expandScientificNumber(factor)
        : ""
      : typeof factor === "string"
        ? factor.trim()
        : "";
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text);
  if (!match || match[0] !== text) {
    throw new TypeError("Factor must be a finite integer or canonical decimal string");
  }
  const whole = match[2] ?? "0";
  const frac = match[3] ?? "";
  const denominator = 10n ** BigInt(frac.length);
  const magnitude = BigInt(whole) * denominator + (frac ? BigInt(frac) : 0n);
  return { numerator: match[1] === "-" ? -magnitude : magnitude, denominator };
}

/**
 * Multiplies a monetary amount by an exact decimal, integer, or bigint factor using
 * explicit rounding (defaults to half-away-from-zero).
 */
export function multiplyMoney<C extends Currency>(
  money: Money<C>,
  factor: string | number | bigint,
  rounding: RoundingMode = "half-away-from-zero",
): Money<C> {
  const validated = createMoney(money.minorUnits, money.currency);
  const { numerator, denominator } = parseExactFactor(factor);
  const rounded = divideWithRounding(validated.minorUnits * numerator, denominator, rounding);
  return createMoney(rounded === 0n ? 0n : rounded, validated.currency);
}

/**
 * Splits a monetary amount across non-negative integer ratios without losing or creating
 * a single minor unit. Any remainder minor units are distributed one-by-one from left to right
 * in the sign of the original amount.
 */
export function allocateMoney<C extends Currency>(
  money: Money<C>,
  ratios: readonly (number | bigint)[],
): Money<C>[] {
  const validated = createMoney(money.minorUnits, money.currency);
  if (!Array.isArray(ratios) || ratios.length === 0) {
    throw new RangeError("Allocation ratios must be a non-empty array");
  }
  const weights: bigint[] = [];
  let totalWeight = 0n;
  for (const ratio of ratios) {
    let weight: bigint;
    if (typeof ratio === "bigint") {
      weight = ratio;
    } else if (typeof ratio === "number" && Number.isSafeInteger(ratio)) {
      weight = BigInt(ratio);
    } else {
      throw new TypeError("Allocation ratios must be safe integers or bigints");
    }
    if (weight < 0n) throw new RangeError("Allocation ratios must be non-negative");
    weights.push(weight);
    totalWeight += weight;
  }
  if (totalWeight <= 0n) {
    throw new RangeError("Allocation ratios must have a positive sum");
  }

  const shares: bigint[] = [];
  let distributed = 0n;
  for (const weight of weights) {
    const share = (validated.minorUnits * weight) / totalWeight;
    shares.push(share);
    distributed += share;
  }

  let remainder = validated.minorUnits - distributed;
  const step = remainder >= 0n ? 1n : -1n;
  for (let i = 0; i < shares.length && remainder !== 0n; i += 1) {
    if (weights[i] === 0n) continue;
    shares[i] = (shares[i] ?? 0n) + step;
    remainder -= step;
  }

  return shares.map((minorUnits) =>
    createMoney(minorUnits === 0n ? 0n : minorUnits, validated.currency),
  );
}

export function moneyDecimal(money: Money): string {
  const validated = createMoney(money.minorUnits, money.currency);
  const decimals = currencyDecimals(validated.currency);
  const magnitude = validated.minorUnits < 0n ? -validated.minorUnits : validated.minorUnits;
  const sign = validated.minorUnits < 0n ? "-" : "";
  if (decimals === 0) return `${sign}${magnitude}`;
  const factor = scaleFactor(decimals);
  const fraction = (magnitude % factor).toString().padStart(decimals, "0");
  return `${sign}${magnitude / factor}.${fraction}`;
}
