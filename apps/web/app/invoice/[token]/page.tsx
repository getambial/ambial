import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";

import { HostedInvoice } from "@/features/invoices/hosted-invoice";
import { t } from "@/i18n";
import { getPublicInvoice } from "@/server/invoices";

export const dynamic = "force-dynamic";
const readInvoice = cache(getPublicInvoice);
type PageProps = { params: Promise<{ token: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { token } = await params;
  const record = await readInvoice(token);
  return {
    title: record ? t("invoices.invoiceNumber", { number: record.number }) : t("invoices.invoice"),
    referrer: "no-referrer",
    robots: { index: false, follow: false },
  };
}

export default async function HostedInvoicePage({ params }: PageProps) {
  const { token } = await params;
  const record = await readInvoice(token);
  if (!record) notFound();
  return (
    <HostedInvoice
      number={record.number}
      invoice={record.invoice}
      companyName={record.companyName}
      shareToken={token}
    />
  );
}
