import { invoiceCurrency, invoiceTaxSummary } from "@ambial/core/invoices";
import { negateMoney, parseMoney } from "@ambial/core/money";
import { Download } from "lucide-react";
import Image from "next/image";

import { AmbialLogo } from "@/components/brand/ambial-logo";
import { MoneyAmount } from "@/components/money/money-amount";
import { buttonVariants } from "@/components/ui/button-variants";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import { type PublicCreditNote, publicCreditNotePdfPath } from "@/lib/invoices";
import { cn } from "@/lib/utils";
import { billingAddressLines, PartyDetails } from "./billing-party-details";
import { InvoiceLinesSummary } from "./invoice-lines-summary";
import { InvoicePrintButton } from "./invoice-print-button";

export function HostedCreditNote({
  creditNote,
  shareToken,
}: {
  creditNote: PublicCreditNote;
  shareToken?: string;
}) {
  const {
    number,
    originalInvoiceNumber,
    originalIssueDate,
    issueDate,
    reason,
    invoice,
    companyName,
  } = creditNote;
  const currency = invoiceCurrency(invoice);
  const grossCredit = negateMoney(parseMoney(invoice.amount, currency));
  let taxSummary = null;
  try {
    taxSummary = invoiceTaxSummary(invoice);
  } catch {
    taxSummary = null;
  }
  const netCredit = taxSummary ? negateMoney(taxSummary.totalNet) : null;
  const taxCredit = taxSummary ? negateMoney(taxSummary.totalTax) : null;
  const nonZeroGroups = taxSummary
    ? taxSummary.byRate.filter((group) => group.tax.minorUnits > 0n)
    : [];
  const seller = invoice.seller;
  const sellerName = seller?.name || companyName;
  const sellerAddressLines = seller ? billingAddressLines(seller) : [];

  return (
    <main className="min-h-dvh bg-shell px-4 py-6 sm:py-10 print:min-h-0 print:bg-white print:p-0">
      <div className="mx-auto max-w-3xl print:max-w-none">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 print:hidden">
          <AmbialLogo width={100} />
          <div className="flex flex-wrap items-center gap-2">
            {shareToken ? (
              <a
                href={publicCreditNotePdfPath(shareToken)}
                download
                className={cn(buttonVariants({ variant: "primary" }), "no-underline")}
              >
                <Download aria-hidden="true" />
                <span>{t("invoices.downloadPdf")}</span>
              </a>
            ) : null}
            <InvoicePrintButton label={t("invoices.printCreditNote")} />
          </div>
        </div>
        <article className="rounded-lg border border-border bg-card p-6 sm:p-10 print:rounded-none print:border-0 print:p-0">
          <header className="pb-6 print:pb-4">
            <h1 className="text-display font-semibold tracking-[-0.03em] text-foreground print:uppercase">
              {t("invoices.creditNote")}
            </h1>
            <p className="mt-1 text-body text-muted-foreground tabular-nums">{number}</p>
            <div className="mt-5 flex flex-wrap items-start gap-4 print:mt-3 print:gap-3">
              {seller?.logoDataUrl ? (
                <Image
                  width={160}
                  height={48}
                  unoptimized
                  src={seller.logoDataUrl}
                  alt={t("invoices.sellerLogo", { name: sellerName })}
                  className="max-h-11 max-w-40 object-contain object-left print:max-h-9 print:max-w-32"
                />
              ) : null}
              <div className="min-w-0 flex-1">
                <p className="text-section font-medium text-foreground">{sellerName}</p>
                <div className="mt-1 flex flex-wrap gap-x-8 gap-y-1 text-caption text-muted-foreground print:gap-x-6">
                  {sellerAddressLines.length > 0 ? (
                    <p className="whitespace-pre-line">{sellerAddressLines.join("\n")}</p>
                  ) : null}
                  {seller?.vatNumber || seller?.companyNumber || seller?.email ? (
                    <div className="grid content-start gap-0.5">
                      {seller.vatNumber ? (
                        <p>
                          {t("invoices.vatRegShort")} {seller.vatNumber}
                        </p>
                      ) : null}
                      {seller.companyNumber ? (
                        <p>
                          {t("invoices.companyRegShort")} {seller.companyNumber}
                        </p>
                      ) : null}
                      {seller.email ? <p>{seller.email}</p> : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </header>

          <div className="grid gap-6 border-y border-border py-6 sm:grid-cols-2 print:grid-cols-2 print:break-inside-avoid print:gap-4 print:py-4">
            <dl className="grid content-start gap-3 text-body print:gap-2">
              <div>
                <dt className="text-caption font-medium uppercase tracking-wider text-faint">
                  {t("invoices.creditNoteDate")}
                </dt>
                <dd className="mt-0.5 text-foreground">{formatDate(issueDate)}</dd>
              </div>
              <div>
                <dt className="text-caption font-medium uppercase tracking-wider text-faint">
                  {t("invoices.originalInvoiceRef")}
                </dt>
                <dd className="mt-0.5 text-foreground">
                  {originalInvoiceNumber} ({formatDate(originalIssueDate)})
                </dd>
              </div>
            </dl>
            <section className="min-w-0">
              <h2 className="text-caption font-medium uppercase tracking-wider text-faint">
                {t("invoices.billTo")}
              </h2>
              <div className="mt-1">
                {invoice.buyer ? (
                  <>
                    <PartyDetails value={invoice.buyer} />
                    {invoice.buyer.companyNumber || invoice.buyer.vatNumber ? (
                      <div className="mt-1 text-caption text-muted-foreground">
                        {invoice.buyer.vatNumber ? (
                          <p>
                            {t("invoices.vatRegShort")} {invoice.buyer.vatNumber}
                          </p>
                        ) : null}
                        {invoice.buyer.companyNumber ? (
                          <p>
                            {t("invoices.companyRegShort")} {invoice.buyer.companyNumber}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <p className="font-medium text-foreground">{invoice.customer}</p>
                )}
              </div>
            </section>
          </div>

          {reason ? (
            <p className="mt-6 break-words text-body text-muted-foreground print:mt-4">{reason}</p>
          ) : null}

          <div className="mt-5 print:mt-4">
            <InvoiceLinesSummary terms={invoice} />
          </div>

          <div className="mt-6 flex justify-end border-t border-border pt-4 print:mt-4 print:break-inside-avoid print:border-0 print:pt-2">
            <dl className="m-0 grid min-w-[min(100%,260px)] max-w-full gap-1.5 text-body tabular-nums">
              {taxSummary && netCredit && taxCredit ? (
                <>
                  <div className="flex justify-between gap-6">
                    <dt className="text-muted-foreground">
                      {t("invoices.creditNoteSubtotalExVat")}
                    </dt>
                    <dd className="m-0 shrink-0">
                      <MoneyAmount value={netCredit} />
                    </dd>
                  </div>
                  {nonZeroGroups.length > 0 ? (
                    nonZeroGroups.map((group) => (
                      <div key={group.rate.id} className="flex justify-between gap-6">
                        <dt className="text-muted-foreground">
                          {t("invoices.creditNoteVatTotal")} · {group.rate.name}
                        </dt>
                        <dd className="m-0 shrink-0">
                          <MoneyAmount value={negateMoney(group.tax)} />
                        </dd>
                      </div>
                    ))
                  ) : (
                    <div className="flex justify-between gap-6">
                      <dt className="text-muted-foreground">{t("invoices.creditNoteVatTotal")}</dt>
                      <dd className="m-0 shrink-0">
                        <MoneyAmount value={taxCredit} />
                      </dd>
                    </div>
                  )}
                </>
              ) : null}
              <div className="flex justify-between gap-6 border-t border-border pt-2 font-medium text-foreground">
                <dt>{t("invoices.creditNoteTotal")}</dt>
                <dd className="m-0 shrink-0 text-section">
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
