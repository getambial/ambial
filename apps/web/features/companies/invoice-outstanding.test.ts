import type { Invoice } from "@ambial/core/invoices";
import { expect, it } from "vitest";
import { invoiceOutstanding } from "./invoice-outstanding";

const draft: Invoice = {
  customer: "Customer",
  description: "Work",
  amount: "100.00",
  currency: "GBP",
  issueDate: "2026-12-01",
  dueDate: "2026-12-10",
};

it("excludes drafts and keeps actual outstanding amounts separate by currency", () => {
  const issued = { ...draft, issuedAt: "2026-12-01T10:00:00Z" };
  expect(
    invoiceOutstanding(
      [
        draft,
        issued,
        { ...issued, currency: "EUR", amount: "250.00" },
        { ...issued, amount: "50.00", dueDate: "2026-12-31" },
      ],
      "2026-12-11",
    ),
  ).toEqual([
    {
      currency: "GBP",
      outstanding: { currency: "GBP", minorUnits: 15000n },
      overdue: { currency: "GBP", minorUnits: 10000n },
    },
    {
      currency: "EUR",
      outstanding: { currency: "EUR", minorUnits: 25000n },
      overdue: { currency: "EUR", minorUnits: 25000n },
    },
  ]);
});
