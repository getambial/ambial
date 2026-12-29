import { expect, it } from "vitest";
import type { SerializedStatementRow } from "../../../lib/statement-import";
import { revolutExchangeLeg } from "./exchange-leg";

const row: SerializedStatementRow = {
  rowNumber: 2,
  account: "EUR wallet",
  transactionId: "synthetic-exchange",
  type: "EXCHANGE",
  completedDate: "2026-11-04",
  description: "Synthetic exchange",
  reference: "",
  amount: { currency: "EUR", minorUnits: "-10000" },
  paymentAmount: { currency: "EUR", minorUnits: "-10000" },
  originalAmount: { currency: "GBP", minorUnits: "8300" },
  fee: { currency: "GBP", minorUnits: "-100" },
  balance: { currency: "EUR", minorUnits: "2000" },
  exchangeRate: "0.830000",
};

it("normalises Revolut's shared ID without changing the saved evidence", () => {
  const before = structuredClone(row);
  expect(revolutExchangeLeg("saved-debit", row)).toEqual({
    id: "saved-debit",
    provider: "revolut",
    reference: "synthetic-exchange",
    completedDate: "2026-11-04",
    amount: row.amount,
    paymentAmount: row.paymentAmount,
    originalAmount: row.originalAmount,
  });
  expect(row).toEqual(before);
});

it.each(["CARD_PAYMENT", "TOPUP", "FEE", "UNKNOWN"])(
  "does not turn a %s row into an exchange leg",
  (type) => {
    expect(revolutExchangeLeg("saved-other", { ...row, type })).toBeNull();
  },
);
