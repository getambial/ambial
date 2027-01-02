import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";

import { HostedCreditNote } from "@/features/invoices/hosted-credit-note";
import { t } from "@/i18n";
import { getPublicCreditNote } from "@/server/invoices";

export const dynamic = "force-dynamic";
const readCreditNote = cache(getPublicCreditNote);
type PageProps = { params: Promise<{ token: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { token } = await params;
  const record = await readCreditNote(token);
  return {
    title: record
      ? t("invoices.creditNoteNumber", { number: record.number })
      : t("invoices.creditNote"),
    referrer: "no-referrer",
    robots: { index: false, follow: false },
  };
}

export default async function HostedCreditNotePage({ params }: PageProps) {
  const { token } = await params;
  const record = await readCreditNote(token);
  if (!record) notFound();
  return <HostedCreditNote creditNote={record} shareToken={token} />;
}
