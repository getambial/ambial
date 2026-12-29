import { describe, expect, it } from "vitest";
import { type ExchangeLeg, pairExchangeLegs } from "./index";

const debit: ExchangeLeg = {
  id: "eur-debit",
  provider: "example-bank",
  reference: "exchange-one",
  completedDate: "2026-11-04",
  amount: { currency: "EUR", minorUnits: "-10000" },
  paymentAmount: { currency: "EUR", minorUnits: "-10000" },
  originalAmount: { currency: "GBP", minorUnits: "8300" },
};
const credit: ExchangeLeg = {
  id: "gbp-credit",
  provider: "example-bank",
  reference: "exchange-one",
  completedDate: "2026-11-04",
  amount: { currency: "GBP", minorUnits: "8200" },
  paymentAmount: { currency: "GBP", minorUnits: "8300" },
  originalAmount: { currency: "EUR", minorUnits: "-10000" },
};

describe("exchange pairing", () => {
  it("pairs reciprocal signed source amounts while preserving a fee in the wallet movement", () => {
    expect(pairExchangeLegs([credit, debit])).toEqual(
      new Map([
        [credit.id, debit.id],
        [debit.id, credit.id],
      ]),
    );
    expect(credit.amount.minorUnits).toBe("8200");
  });

  it("leaves a single leg pending until the other leg is supplied", () => {
    expect(pairExchangeLegs([debit]).size).toBe(0);
    expect(pairExchangeLegs([debit, credit]).get(debit.id)).toBe(credit.id);
  });

  it.each<Partial<ExchangeLeg>>([
    { provider: "another-bank" },
    { reference: "another-exchange" },
    { reference: "" },
    { completedDate: "2026-11-05" },
    { amount: { currency: "GBP", minorUnits: "-8200" } },
    { amount: { currency: "GBP", minorUnits: "0" } },
    { amount: { currency: "EUR", minorUnits: "8200" } },
    { paymentAmount: { currency: "EUR", minorUnits: "8300" } },
    { paymentAmount: { currency: "GBP", minorUnits: "-8300" } },
    { originalAmount: { currency: "EUR", minorUnits: "10000" } },
    { originalAmount: { currency: "EUR", minorUnits: "-9999" } },
  ])("does not infer a pair from a shared reference with incompatible evidence %j", (patch) => {
    expect(pairExchangeLegs([debit, { ...credit, ...patch }]).size).toBe(0);
  });

  it("does not choose a counterpart when more than two legs share a source reference", () => {
    expect(pairExchangeLegs([debit, credit, { ...credit, id: "another-credit" }]).size).toBe(0);
  });

  it("compares amounts exactly beyond Number precision", () => {
    const largeDebit = {
      ...debit,
      amount: { currency: "EUR", minorUnits: "-900719925474099301" },
      paymentAmount: { currency: "EUR", minorUnits: "-900719925474099301" },
    } satisfies ExchangeLeg;
    const largeCredit = {
      ...credit,
      originalAmount: { currency: "EUR", minorUnits: "-900719925474099301" },
    } satisfies ExchangeLeg;
    expect(pairExchangeLegs([largeDebit, largeCredit]).size).toBe(2);
    expect(
      pairExchangeLegs([
        largeDebit,
        {
          ...largeCredit,
          originalAmount: { currency: "EUR", minorUnits: "-900719925474099300" },
        },
      ]).size,
    ).toBe(0);
  });
});
