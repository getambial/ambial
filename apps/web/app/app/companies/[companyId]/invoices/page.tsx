import { t } from "@/i18n";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { InvoicesScreen } from "@/features/invoices/invoices-screen";
import { getCompany } from "@/server/companies";
import { getEmailAvailability, listInvoiceEmailDeliveries } from "@/server/email";
import { listInvoices, loadEditorDefaults, loadInvoice } from "@/server/invoices";
import { listRecurringSchedules } from "@/server/recurring-invoices";
import { getUser } from "@/server/session";
import {
  createRecurringAction,
  deleteRecurringAction,
  issueCreditNoteAction,
  issueInvoiceAction,
  runDueRecurringAction,
  runRecurringAction,
  saveCustomerAction,
  saveDraftAction,
  sendInvoiceEmailAction,
  setRecurringStatusAction,
  updateRecurringAction,
  voidInvoiceAction,
} from "./actions";

export const metadata: Metadata = { title: t("app.invoicesTitle") };

export default async function InvoicesPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ invoice?: string | string[]; tab?: string | string[] }>;
}) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const company = await getCompany(user.id, companyId);
  if (!company) notFound();
  const resolvedSearch = await searchParams;
  const query = resolvedSearch.invoice;
  const selected = Array.isArray(query) ? query[0] : query;
  const rawTab = Array.isArray(resolvedSearch.tab) ? resolvedSearch.tab[0] : resolvedSearch.tab;
  const initialTab = rawTab === "recurring" ? "recurring" : "invoices";

  const [summaries, recurringSchedules, defaults, selectedInvoice, emailDeliveries] =
    await Promise.all([
      selected ? [] : listInvoices(user.id, companyId),
      selected ? [] : listRecurringSchedules(user.id, companyId),
      selected || initialTab === "recurring" ? loadEditorDefaults(user.id, companyId) : null,
      selected && selected !== "new" ? loadInvoice(user.id, companyId, selected) : null,
      selected && selected !== "new"
        ? listInvoiceEmailDeliveries(user.id, companyId, selected)
        : [],
    ]);
  const emailConfigured = getEmailAvailability().configured;
  return (
    <InvoicesScreen
      companyId={companyId}
      companyName={company.name}
      key={`${companyId}/${selected ?? ""}/${initialTab}`}
      selected={selected}
      initialTab={initialTab}
      invoices={summaries}
      recurringSchedules={recurringSchedules}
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
        createRecurring: createRecurringAction.bind(null, companyId),
        updateRecurring: updateRecurringAction.bind(null, companyId),
        setRecurringStatus: setRecurringStatusAction.bind(null, companyId),
        deleteRecurring: deleteRecurringAction.bind(null, companyId),
        runRecurring: runRecurringAction.bind(null, companyId),
        runDueRecurring: runDueRecurringAction.bind(null, companyId),
      }}
    />
  );
}
