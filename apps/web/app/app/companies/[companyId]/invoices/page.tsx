import { t } from "@/i18n";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { InvoicesScreen } from "@/features/invoices/invoices-screen";
import { getCompany } from "@/server/companies";
import { getEmailAvailability, listInvoiceEmailDeliveries } from "@/server/email";
import { listInvoices, loadEditorDefaults, loadInvoice } from "@/server/invoices";
import { getUser } from "@/server/session";
import {
  issueCreditNoteAction,
  issueInvoiceAction,
  saveCustomerAction,
  saveDraftAction,
  sendInvoiceEmailAction,
  voidInvoiceAction,
} from "./actions";

export const metadata: Metadata = { title: t("app.invoicesTitle") };

export default async function InvoicesPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ invoice?: string | string[] }>;
}) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const company = await getCompany(user.id, companyId);
  if (!company) notFound();
  const query = (await searchParams).invoice;
  const selected = Array.isArray(query) ? query[0] : query;
  const [summaries, defaults, selectedInvoice, emailDeliveries] = await Promise.all([
    selected ? [] : listInvoices(user.id, companyId),
    selected ? loadEditorDefaults(user.id, companyId) : null,
    selected && selected !== "new" ? loadInvoice(user.id, companyId, selected) : null,
    selected && selected !== "new" ? listInvoiceEmailDeliveries(user.id, companyId, selected) : [],
  ]);
  const emailConfigured = getEmailAvailability().configured;
  return (
    <InvoicesScreen
      companyId={companyId}
      companyName={company.name}
      key={`${companyId}/${selected ?? ""}`}
      selected={selected}
      invoices={summaries}
      defaults={defaults}
      selectedInvoice={selectedInvoice}
      emailConfigured={emailConfigured}
      emailDeliveries={emailDeliveries}
      actions={{
        saveDraft: saveDraftAction.bind(null, companyId),
        issue: issueInvoiceAction.bind(null, companyId),
        saveCustomer: saveCustomerAction.bind(null, companyId),
        voidInvoice: voidInvoiceAction.bind(null, companyId),
        issueCreditNote: issueCreditNoteAction.bind(null, companyId),
        sendEmail: sendInvoiceEmailAction.bind(null, companyId),
      }}
    />
  );
}
