import { t } from "@/i18n";
import Image from "next/image";
import type { BillingParty } from "@ambial/core/invoices";

import { bankDetailFields } from "./bank-detail-fields";

export function billingAddressLines(value: BillingParty) {
  return [
    value.addressLine1,
    value.addressLine2,
    [value.city, value.postalCode].filter(Boolean).join(" "),
    value.country,
  ].filter((line) => line.trim());
}

export function PartyDetails({ value }: { value: BillingParty }) {
  return (
    <div className="min-w-0 text-body break-words">
      {value.name ? <p className="font-medium text-foreground">{value.name}</p> : null}
      <p className="whitespace-pre-line text-muted-foreground">
        {billingAddressLines(value).join("\n")}
      </p>
      {value.email ? <p className="text-muted-foreground">{value.email}</p> : null}
    </div>
  );
}

export function SellerDetails({ value }: { value: BillingParty }) {
  return (
    <div className="min-w-0 space-y-2">
      {value.logoDataUrl ? (
        <Image
          width={160}
          height={56}
          unoptimized
          src={value.logoDataUrl}
          alt={t("invoices.sellerLogo", { name: value.name })}
          className="max-h-14 max-w-40 object-contain object-left"
        />
      ) : null}
      <PartyDetails value={value} />
      {value.companyNumber || value.vatNumber ? (
        <dl className="text-caption text-muted-foreground">
          {value.companyNumber ? (
            <div>
              <dt className="inline">{t("invoices.companyNumber")} </dt>
              <dd className="inline break-words">{value.companyNumber}</dd>
            </div>
          ) : null}
          {value.vatNumber ? (
            <div>
              <dt className="inline">{t("invoices.vatNumber")} </dt>
              <dd className="inline break-words">{value.vatNumber}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </div>
  );
}

export function InvoicePaymentInstructions({ seller }: { seller?: BillingParty }) {
  if (!seller) return null;
  const bankFields = bankDetailFields.filter(({ key }) => seller[key]);
  if (!seller.paymentInstructions && !bankFields.length) return null;
  return (
    <section className="mt-5 grid gap-3 border-t border-border pt-4 print:break-inside-avoid">
      {seller.paymentInstructions && (
        <div>
          <h3 className="text-body font-medium">{t("invoices.paymentTerms")}</h3>
          <p className="mt-1 whitespace-pre-line break-words text-body">
            {seller.paymentInstructions}
          </p>
        </div>
      )}
      {bankFields.length > 0 && (
        <div>
          <h3 className="text-body font-medium">{t("invoices.bankDetails")}</h3>
          <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-body">
            {bankFields.map(({ key, label }) => (
              <div key={key} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="break-words">{seller[key]}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </section>
  );
}
