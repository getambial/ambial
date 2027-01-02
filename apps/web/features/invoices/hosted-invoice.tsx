import type { BillingParty, Invoice } from "@ambial/core/invoices";
import { Download } from "lucide-react";
import Image from "next/image";

import { AmbialLogo } from "@/components/brand/ambial-logo";
import { buttonVariants } from "@/components/ui/button-variants";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import { publicInvoicePdfPath } from "@/lib/invoices";
import { cn } from "@/lib/utils";
import { bankDetailFields } from "./bank-detail-fields";
import { billingAddressLines, PartyDetails } from "./billing-party-details";
import { InvoiceLinesSummary, InvoiceTotalsBreakdown } from "./invoice-lines-summary";
import { InvoicePrintButton } from "./invoice-print-button";

function SellerHeader({ seller, companyName }: { seller?: BillingParty; companyName: string }) {
  const name = seller?.name || companyName;
  const addressLines = seller ? billingAddressLines(seller) : [];
  const hasRegs = Boolean(seller?.vatNumber || seller?.companyNumber || seller?.email);
  return (
    <div className="mt-5 flex flex-wrap items-start gap-4 print:mt-3 print:gap-3">
      {seller?.logoDataUrl ? (
        <Image
          width={160}
          height={48}
          unoptimized
          src={seller.logoDataUrl}
          alt={t("invoices.sellerLogo", { name })}
          className="max-h-11 max-w-40 object-contain object-left print:max-h-9 print:max-w-32"
        />
      ) : null}
      <div className="min-w-0 flex-1">
        <p className="text-section font-medium text-foreground">{name}</p>
        <div className="mt-1 flex flex-wrap gap-x-8 gap-y-1 text-caption text-muted-foreground print:gap-x-6">
          {addressLines.length > 0 ? (
            <p className="whitespace-pre-line">{addressLines.join("\n")}</p>
          ) : null}
          {hasRegs ? (
            <div className="grid content-start gap-0.5">
              {seller?.vatNumber ? (
                <p>
                  {t("invoices.vatRegShort")} {seller.vatNumber}
                </p>
              ) : null}
              {seller?.companyNumber ? (
                <p>
                  {t("invoices.companyRegShort")} {seller.companyNumber}
                </p>
              ) : null}
              {seller?.email ? <p>{seller.email}</p> : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function HostedInvoice({
  number,
  invoice,
  companyName,
  shareToken,
}: {
  number: string;
  invoice: Invoice;
  companyName: string;
  shareToken?: string;
}) {
  const seller = invoice.seller;
  const bankFields = seller ? bankDetailFields.filter(({ key }) => seller[key]) : [];

  return (
    <main className="min-h-dvh bg-shell px-4 py-6 sm:py-10 print:min-h-0 print:bg-white print:p-0">
      <div className="mx-auto max-w-3xl print:max-w-none">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 print:hidden">
          <AmbialLogo width={100} />
          <div className="flex flex-wrap items-center gap-2">
            {shareToken ? (
              <a
                href={publicInvoicePdfPath(shareToken)}
                download
                className={cn(buttonVariants({ variant: "primary" }), "no-underline")}
              >
                <Download aria-hidden="true" />
                <span>{t("invoices.downloadPdf")}</span>
              </a>
            ) : null}
            <InvoicePrintButton />
          </div>
        </div>
        <article className="rounded-lg border border-border bg-card p-6 sm:p-10 print:rounded-none print:border-0 print:p-0">
          <header className="pb-6 print:pb-4">
            <h1 className="text-display font-semibold tracking-[-0.03em] text-foreground print:uppercase">
              {t("invoices.invoice")}
            </h1>
            <p className="mt-1 text-body text-muted-foreground tabular-nums">{number}</p>
            <SellerHeader seller={seller} companyName={companyName} />
          </header>

          <div
            className={`grid gap-6 border-y border-border py-6 sm:grid-cols-2 print:break-inside-avoid print:gap-4 print:py-4 ${
              bankFields.length > 0 ? "md:grid-cols-3 print:grid-cols-3" : "print:grid-cols-2"
            }`}
          >
            <dl className="grid content-start gap-3 text-body print:gap-2">
              <div>
                <dt className="text-caption font-medium uppercase tracking-wider text-faint">
                  {t("invoices.invoiceDate")}
                </dt>
                <dd className="mt-0.5 text-foreground">{formatDate(invoice.issueDate)}</dd>
              </div>
              <div>
                <dt className="text-caption font-medium uppercase tracking-wider text-faint">
                  {t("invoices.paymentDue")}
                </dt>
                <dd className="mt-0.5 text-foreground">{formatDate(invoice.dueDate)}</dd>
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

            {bankFields.length > 0 && seller ? (
              <section className="min-w-0">
                <h2 className="text-caption font-medium uppercase tracking-wider text-faint">
                  {t("invoices.howToPay")}
                </h2>
                <dl className="mt-1 grid gap-1.5 text-body">
                  {bankFields.map(({ key, label }) => (
                    <div key={key}>
                      <dt className="text-caption text-faint">{label}</dt>
                      <dd className="break-words font-medium text-foreground">{seller[key]}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            ) : null}
          </div>

          {invoice.description ? (
            <p className="mt-6 break-words text-body text-muted-foreground print:mt-4">
              {invoice.description}
            </p>
          ) : null}

          <div className="mt-5 print:mt-4">
            <InvoiceLinesSummary terms={invoice} />
          </div>

          <div className="mt-6 flex justify-end border-t border-border pt-4 print:mt-4 print:break-inside-avoid print:border-0 print:pt-2">
            <InvoiceTotalsBreakdown terms={invoice} />
          </div>

          {seller?.paymentInstructions ? (
            <section className="mt-6 border-t border-border pt-4 print:mt-4 print:break-inside-avoid print:pt-3">
              <h3 className="text-caption font-medium uppercase tracking-wider text-faint">
                {t("invoices.paymentTerms")}
              </h3>
              <p className="mt-1.5 whitespace-pre-line break-words text-body text-muted-foreground">
                {seller.paymentInstructions}
              </p>
            </section>
          ) : null}
        </article>
      </div>
    </main>
  );
}
