import { expect, it } from "vitest";
import type { InvoiceRecord } from "@/lib/invoices";
import { overviewInvoices } from "./overview-invoices";

it("includes only issued sales in the month to date and keeps overdue balances in their currency", () => {
  const record: InvoiceRecord = {
    id: "sale",
    companyId: "company",
    version: 1,
    number: "INV-001",
    shareToken: null,
    createdAt: "2026-12-01",
    updatedAt: "2026-12-01",
    invoice: {
      customer: "Test",
      description: "Services",
      amount: "12.34",
      currency: "EUR",
      issueDate: "2026-12-01",
      dueDate: "2026-12-02",
      issuedAt: "2026-12-01T10:00:00Z",
    },
  };
  const result = overviewInvoices(
    [
      record,
      {
        ...record,
        id: "gbp",
        invoice: { ...record.invoice, currency: "GBP", dueDate: "2026-12-31" },
      },
      {
        ...record,
        id: "prior",
        invoice: {
          ...record.invoice,
          issueDate: "2026-11-30",
          payment: { lineId: "payment", approvedAt: "2026-12-01" },
        },
      },
      {
        ...record,
        id: "future",
        invoice: { ...record.invoice, issueDate: "2026-12-10", dueDate: "2026-12-31" },
      },
      { ...record, id: "draft", number: null, invoice: { ...record.invoice, issuedAt: undefined } },
    ],
    "2026-12-03",
  );
  expect(result.sales).toEqual([
    { currency: "EUR", minorUnits: 1234n },
    { currency: "GBP", minorUnits: 1234n },
  ]);
  expect(result.overdue.map((row) => row.id)).toEqual(["sale"]);
  expect(result.activity).toHaveLength(4);
});
