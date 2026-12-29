import { expect, it } from "vitest";
import { isStatementLoanRepayment } from "./statement-loan-repayment";

const amount = { currency: "GBP", minorUnits: "-4000" } as const;
const payment = {
  type: "TRANSFER",
  amount,
  originalAmount: amount,
  paymentAmount: amount,
  fee: { currency: "GBP", minorUnits: "0" } as const,
};

it("accepts a transfer or card debit where the entire wallet movement can repay principal", () => {
  for (const type of ["TRANSFER", "CARD_PAYMENT"])
    expect(isStatementLoanRepayment("revolut", { ...payment, type })).toBe(true);
});

it.each<Partial<Parameters<typeof isStatementLoanRepayment>[1]>>([
  { type: "FEE" },
  { type: "EXCHANGE" },
  { type: "TOPUP" },
  { amount: { ...amount, minorUnits: "4000" } },
  { fee: { ...amount, minorUnits: "-30" } },
  { originalAmount: { currency: "EUR", minorUnits: "-4000" } },
  { paymentAmount: { ...amount, minorUnits: "-3999" } },
])("leaves ineligible or composite movements unallocated %j", (change) => {
  expect(isStatementLoanRepayment("revolut", { ...payment, ...change })).toBe(false);
});
