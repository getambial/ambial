import { t } from "@/i18n";
import { invoiceTotals } from "@ambial/core/invoices";
import { addMoney, type Currency, type Money } from "@ambial/core/money";
import type { InvoiceSummary } from "@/lib/invoices";

export type OverviewEvent = { at: string; text: string; href: string };

export function overviewInvoices(records: InvoiceSummary[], asOf: string) {
  const sales = new Map<Currency, Money>();
  const overdue: { id: string; number: string; amount: Money; dueDate: string }[] = [];
  const activity: OverviewEvent[] = [];
  for (const { id, number, invoice } of records) {
    if (!invoice.issuedAt || !number) continue;
    const { issuedIncome, overdue: amount } = invoiceTotals(invoice, asOf);
    if (invoice.issueDate.slice(0, 7) === asOf.slice(0, 7) && invoice.issueDate <= asOf) {
      const previous = sales.get(issuedIncome.currency);
      sales.set(issuedIncome.currency, previous ? addMoney(previous, issuedIncome) : issuedIncome);
    }
    if (amount.minorUnits > 0n) overdue.push({ id, number, amount, dueDate: invoice.dueDate });
    activity.push({
      at: invoice.issuedAt,
      text: t("company.invoiceIssued", { number, customer: invoice.customer }),
      href: `/invoices?invoice=${id}`,
    });
  }
  overdue.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  return { sales: [...sales.values()], overdue, activity };
}
