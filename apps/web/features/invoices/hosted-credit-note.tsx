import {
  invoiceCurrency,
  invoiceNetAmount,
  invoiceTaxAmount,
  invoiceTaxSummary,
} from "@ambial/core/invoices";
import { negateMoney, parseMoney } from "@ambial/core/money";
import { AmbialLogo } from "@/components/brand/ambial-logo";
import { MoneyAmount } from "@/components/money/money-amount";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { PublicCreditNote } from "@/lib/invoices";
import { PartyDetails, SellerDetails } from "./billing-party-details";
import { InvoiceLinesSummary } from "./invoice-lines-summary";
import { InvoicePrintButton } from "./invoice-print-button";

export function HostedCreditNote({ creditNote }: { creditNote: PublicCreditNote }) {
  const { number, originalInvoiceNumber, originalIssueDate, issueDate, reason, invoice } =
    creditNote;
  const currency = invoiceCurrency(invoice);
  const grossCredit = negateMoney(parseMoney(invoice.amount, currency));
  const netCredit = negateMoney(invoiceNetAmount(invoice));
  const taxCredit = negateMoney(invoiceTaxAmount(invoice));
  const taxSummary = invoiceTaxSummary(invoice);

  return (
    <main className="min-h-dvh bg-shell px-4 py-6 sm:py-10 print:min-h-0 print:bg-white print:p-0">
      <div className="mx-auto max-w-3xl">
        <div className="mb-5 flex items-center justify-between print:hidden">
          <AmbialLogo width={100} />
          <InvoicePrintButton label={t("invoices.printCreditNote")} />
        </div>
        <article className="rounded-lg border border-border bg-card p-5 sm:p-10 print:rounded-none print:border-0 print:p-0">
          <header className="grid gap-5 border-b border-border pb-6 sm:grid-cols-2 print:grid-cols-2">
            <div>
              <h1>{t("invoices.creditNoteNumber", { number })}</h1>
              <p className="mt-2 break-words text-muted-foreground">{reason}</p>
            </div>
            <dl className="grid content-start gap-1 text-body sm:justify-self-end print:justify-self-end">
              <div>
                <dt className="inline text-muted-foreground">{t("invoices.creditNoteDate")} </dt>
                <dd className="inline">{formatDate(issueDate)}</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">
                  {t("invoices.originalInvoiceRef")}{" "}
                </dt>
                <dd className="inline">
                  {originalInvoiceNumber} ({formatDate(originalIssueDate)})
                </dd>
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
          <div className="mt-6 flex justify-end border-t border-border pt-4 print:break-inside-avoid">
            <dl className="m-0 grid min-w-[260px] gap-1.5 text-body tabular-nums">
              {taxSummary ? (
                <>
                  <div className="flex justify-between gap-6">
                    <dt className="text-muted-foreground">
                      {t("invoices.creditNoteSubtotalExVat")}
                    </dt>
                    <dd className="m-0">
                      <MoneyAmount value={netCredit} />
                    </dd>
                  </div>
                  <div className="flex justify-between gap-6">
                    <dt className="text-muted-foreground">{t("invoices.creditNoteVatTotal")}</dt>
                    <dd className="m-0">
                      <MoneyAmount value={taxCredit} />
                    </dd>
                  </div>
                </>
              ) : null}
              <div className="flex justify-between gap-6 border-t border-border pt-2 font-medium text-foreground">
                <dt>{t("invoices.creditNoteTotal")}</dt>
                <dd className="m-0 text-section">
                  <MoneyAmount value={grossCredit} />
                </dd>
              </div>
            </dl>
          </div>
        </article>
      </div>
    </main>
  );
}
