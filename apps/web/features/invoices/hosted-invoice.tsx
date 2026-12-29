import { t } from "@/i18n";
import { type Invoice, invoiceCurrency } from "@ambial/core/invoices";
import { parseMoney } from "@ambial/core/money";

import { AmbialLogo } from "@/components/brand/ambial-logo";
import { MoneyAmount } from "@/components/money/money-amount";
import { formatDate } from "@/lib/format";
import { InvoicePaymentInstructions, PartyDetails, SellerDetails } from "./billing-party-details";
import { InvoiceLinesSummary } from "./invoice-lines-summary";
import { InvoicePrintButton } from "./invoice-print-button";

export function HostedInvoice({ number, invoice }: { number: string; invoice: Invoice }) {
  return (
    <main className="min-h-dvh bg-shell px-4 py-6 sm:py-10 print:min-h-0 print:bg-white print:p-0">
      <div className="mx-auto max-w-3xl">
        <div className="mb-5 flex items-center justify-between print:hidden">
          <AmbialLogo width={100} />
          <InvoicePrintButton />
        </div>
        <article className="rounded-lg border border-border bg-card p-5 sm:p-10 print:rounded-none print:border-0 print:p-0">
          <header className="grid gap-5 border-b border-border pb-6 sm:grid-cols-2 print:grid-cols-2">
            <div>
              <h1>{t("invoices.invoiceNumber", { number })}</h1>
              <p className="mt-2 break-words text-muted-foreground">{invoice.description}</p>
            </div>
            <dl className="grid content-start gap-1 text-body sm:justify-self-end print:justify-self-end">
              <div>
                <dt className="inline text-muted-foreground">{t("invoices.invoiceDate")} </dt>
                <dd className="inline">{formatDate(invoice.issueDate)}</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">{t("invoices.paymentDue")} </dt>
                <dd className="inline">{formatDate(invoice.dueDate)}</dd>
              </div>
            </dl>
          </header>
          <div className="my-7 grid gap-6 sm:grid-cols-2 print:grid-cols-2 print:break-inside-avoid">
            <section>
              <h2 className="mb-2 text-caption text-muted-foreground">{t("invoices.from")}</h2>
              {invoice.seller && <SellerDetails value={invoice.seller} />}
            </section>
            <section>
              <h2 className="mb-2 text-caption text-muted-foreground">{t("invoices.billTo")}</h2>
              {invoice.buyer && <PartyDetails value={invoice.buyer} />}
            </section>
          </div>
          <InvoiceLinesSummary terms={invoice} />
          <div className="mt-6 flex flex-wrap items-baseline justify-end gap-3 border-t border-border pt-4 print:break-inside-avoid">
            <span>{t("invoices.invoiceTotal")}</span>
            <strong className="text-title">
              <MoneyAmount value={parseMoney(invoice.amount, invoiceCurrency(invoice))} />
            </strong>
          </div>
          <InvoicePaymentInstructions seller={invoice.seller} />
        </article>
      </div>
    </main>
  );
}
