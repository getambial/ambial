import { parseMoney, serializeMoney, type Currency } from "@ambial/core/money";
import { describe, expect, it } from "vitest";
import { statementExpenseAmount } from "./expense-amount";

function row(type: string, value: string, currency: Currency = "GBP") {
  const amount = serializeMoney(parseMoney(value, currency));
  return {
    type,
    amount,
    paymentAmount: amount,
    originalAmount: amount,
    fee: serializeMoney(parseMoney("0", currency)),
    exchangeRate: null,
  };
}

describe("statement expense eligibility", () => {
  it("maps a Revolut card debit to a positive expense in the wallet currency", () => {
    expect(statementExpenseAmount("revolut", row("CARD_PAYMENT", "-10.50", "EUR"))).toEqual(
      parseMoney("10.50", "EUR"),
    );
  });

  it("offers standalone Revolut fee debits using the full wallet movement", () => {
    expect(statementExpenseAmount("revolut", row("FEE", "-5.00", "GBP"))).toEqual(
      parseMoney("5.00", "GBP"),
    );
  });

  it.each([
    ["revolut", "TRANSFER", "75.00"],
    ["revolut", "TRANSFER", "0.00"],
    ["revolut", "EXCHANGE", "-101.00"],
    ["revolut", "TOPUP", "-5.00"],
    ["other-bank", "FEE", "-5.00"],
    ["revolut", "FEE", "0.00"],
    ["revolut", "FEE", "5.00"],
    ["another-bank", "CARD_PAYMENT", "-10.50"],
    ["revolut", "CARD_PAYMENT", "10.50"],
  ])("excludes %s %s movement %s", (provider, type, amount) => {
    expect(statementExpenseAmount(provider, row(type, amount))).toBeNull();
  });
});
