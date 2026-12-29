export type MoneyInputErrorCode = "decimal-type" | "decimal-format";

export class MoneyInputError extends TypeError {
  constructor(
    public readonly code: MoneyInputErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const currencies = ["GBP", "EUR", "USD"] as const;

export type Currency = (typeof currencies)[number];

export type Money = Readonly<{
  currency: Currency;
  minorUnits: bigint;
}>;

export type SerializedMoney = Readonly<{
  currency: Currency;
  minorUnits: string;
}>;

export function isCurrency(value: unknown): value is Currency {
  return currencies.some((currency) => currency === value);
}

function assertCurrency(value: unknown): asserts value is Currency {
  if (!isCurrency(value)) {
    throw new TypeError("Currency must be GBP, EUR, or USD");
  }
}

export function createMoney(minorUnits: bigint, currency: Currency): Money {
  assertCurrency(currency);
  if (typeof minorUnits !== "bigint") {
    throw new TypeError("Minor units must be a bigint");
  }

  return Object.freeze({ currency, minorUnits });
}

export function parseMoney(decimal: string, currency: Currency): Money {
  assertCurrency(currency);
  if (typeof decimal !== "string") {
    throw new MoneyInputError("decimal-type", "Amount must be a decimal string");
  }

  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(decimal);
  if (!match || match[0] !== decimal) {
    throw new MoneyInputError(
      "decimal-format",
      "Amount must be a decimal string with at most two fractional digits",
    );
  }

  const whole = match[2];
  if (whole === undefined) {
    throw new TypeError("Amount must contain a whole part");
  }
  const fraction = (match[3] ?? "").padEnd(2, "0");
  const magnitude = BigInt(whole) * 100n + BigInt(fraction);
  return createMoney(match[1] === "-" ? -magnitude : magnitude, currency);
}

export function serializeMoney(money: Money): SerializedMoney {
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
export function addMoney(first: Money, ...rest: readonly Money[]): Money {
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

export const currencySymbols = Object.freeze({ GBP: "£", EUR: "€", USD: "$" } satisfies Record<
  Currency,
  string
>);

export function moneyDecimal({ minorUnits }: Money): string {
  const magnitude = minorUnits < 0n ? -minorUnits : minorUnits;
  const fraction = (magnitude % 100n).toString().padStart(2, "0");
  return `${minorUnits < 0n ? "-" : ""}${magnitude / 100n}.${fraction}`;
}
