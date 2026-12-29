import { describe, expect, it } from "vitest";
import { createMoney, parseMoney } from "../money/index.js";
import { cardExpenseAmount, expenseAmount, expensePerformance } from "./index.js";

const decimalCurrencies = ["GBP", "EUR", "USD"] as const;

describe("settled expenses", () => {
  it.each(decimalCurrencies)(
    "uses the full separately charged bank fee debit in %s",
    (currency) => {
      expect(expenseAmount("bank-fee", parseMoney("-12.34", currency))).toEqual(
        parseMoney("12.34", currency),
      );
      expect(expenseAmount("bank-fee", parseMoney("0.00", currency))).toBeNull();
      expect(expenseAmount("bank-fee", parseMoney("12.34", currency))).toBeNull();
    },
  );

  it("preserves large fee amounts and excludes movements without an expense kind", () => {
    expect(expenseAmount("bank-fee", parseMoney("-9007199254740993.99", "EUR"))).toEqual(
      parseMoney("9007199254740993.99", "EUR"),
    );
    expect(expenseAmount("other", parseMoney("-100.00", "GBP"))).toBeNull();
  });
});

describe("card expenses", () => {
  it.each(decimalCurrencies)("uses the full settled wallet debit in %s", (currency) => {
    expect(cardExpenseAmount("card-payment", parseMoney("-123.45", currency))).toEqual(
      parseMoney("123.45", currency),
    );
  });

  it("preserves precision beyond the safe integer range", () => {
    expect(cardExpenseAmount("card-payment", parseMoney("-9007199254740993.99", "EUR"))).toEqual(
      parseMoney("9007199254740993.99", "EUR"),
    );
  });

  it.each([
    ["card-payment", 0n],
    ["card-payment", 100n],
    ["other", -100n],
    ["other", 0n],
    ["other", 100n],
  ] as const)("does not classify %s movement %s as an expense", (kind, minorUnits) => {
    expect(cardExpenseAmount(kind, createMoney(minorUnits, "GBP"))).toBeNull();
  });

  it("validates the settlement currency and minor units at runtime", () => {
    // @ts-expect-error Checking the runtime contract for untyped callers.
    expect(() => cardExpenseAmount("card-payment", { currency: "ZZZ", minorUnits: -1n })).toThrow(
      TypeError,
    );
    // @ts-expect-error Checking the runtime contract for untyped callers.
    expect(() => cardExpenseAmount("other", { currency: "GBP", minorUnits: -1 })).toThrow(
      TypeError,
    );
  });

  it("keeps the card-only contract for untyped callers", () => {
    // @ts-expect-error Checking the runtime contract for untyped callers.
    expect(cardExpenseAmount("bank-fee", parseMoney("-5.00", "GBP"))).toBeNull();
  });
});

describe("expense performance", () => {
  it.each(decimalCurrencies)("subtracts expenses from income exactly in %s", (currency) => {
    expect(expensePerformance(parseMoney("0.30", currency), parseMoney("0.20", currency))).toEqual({
      income: parseMoney("0.30", currency),
      expenses: parseMoney("0.20", currency),
      profit: parseMoney("0.10", currency),
    });
  });

  it("preserves large amounts and losses", () => {
    expect(
      expensePerformance(parseMoney("9007199254740993.99", "GBP"), parseMoney("0.01", "GBP"))
        .profit,
    ).toEqual(parseMoney("9007199254740993.98", "GBP"));
    expect(
      expensePerformance(parseMoney("0.00", "USD"), parseMoney("12.34", "USD")).profit,
    ).toEqual(parseMoney("-12.34", "USD"));
  });

  it("requires a valuation before combining currencies", () => {
    expect(() =>
      expensePerformance(parseMoney("100.00", "GBP"), parseMoney("20.00", "EUR")),
    ).toThrow("Cannot add EUR to GBP without a valuation");
  });

  it("validates money supplied by untyped callers", () => {
    expect(() =>
      // @ts-expect-error Checking the runtime contract for untyped callers.
      expensePerformance({ currency: "ZZZ", minorUnits: 100n }, parseMoney("1.00", "GBP")),
    ).toThrow(TypeError);
    expect(() =>
      // @ts-expect-error Checking the runtime contract for untyped callers.
      expensePerformance(parseMoney("1.00", "GBP"), { currency: "GBP", minorUnits: 100 }),
    ).toThrow(TypeError);
  });
});
