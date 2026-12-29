import { type Invoice, invoiceTotals } from "@ambial/core/invoices";
import { addMoney, type Currency, type Money } from "@ambial/core/money";

export type InvoiceOutstanding = { currency: Currency; outstanding: Money; overdue: Money };

export function invoiceOutstanding(invoices: Invoice[], asOf: string): InvoiceOutstanding[] {
  const summaries = new Map<Currency, InvoiceOutstanding>();
  for (const invoice of invoices) {
    if (!invoice.issuedAt) continue;
    const totals = invoiceTotals(invoice, asOf);
    const currency = totals.outstanding.currency;
    const previous = summaries.get(currency);
    summaries.set(currency, {
      currency,
      outstanding: previous
        ? addMoney(previous.outstanding, totals.outstanding)
        : totals.outstanding,
      overdue: previous ? addMoney(previous.overdue, totals.overdue) : totals.overdue,
    });
  }
  return [...summaries.values()];
}
