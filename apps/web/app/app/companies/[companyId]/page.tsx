import { t } from "@/i18n";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { CompanyOverview } from "@/features/companies/company-overview";
import { invoiceOutstanding } from "@/features/companies/invoice-outstanding";
import { overviewInvoices } from "@/features/companies/overview-invoices";
import { listRecentImports, listWallets, StatementImportError } from "@/server/imports/statements";
import { InvoiceStoreError, listInvoices } from "@/server/invoices";
import { loadReportOverview } from "@/server/reports";
import { getUser } from "@/server/session";

export const metadata: Metadata = { title: t("app.overviewTitle") };

export default async function CompanyPage({ params }: { params: Promise<{ companyId: string }> }) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const asOf = new Date().toISOString().slice(0, 10);
  const [invoices, wallets, imports, reportOverview] = await Promise.all([
    listInvoices(user.id, companyId),
    listWallets(user.id, companyId),
    listRecentImports(user.id, companyId),
    loadReportOverview(user.id, companyId, { from: `${asOf.slice(0, 7)}-01`, to: asOf }),
  ]).catch((error: unknown) => {
    if (
      (error instanceof InvoiceStoreError || error instanceof StatementImportError) &&
      error.code === "not-found"
    )
      notFound();
    throw error;
  });
  const activeInvoices = invoices.filter((item) => !item.voided && !item.creditNote);
  const { overdue, activity } = overviewInvoices(activeInvoices, asOf);
  const events = [
    ...activity,
    ...imports.map((row) => ({
      at: row.importedAt,
      text: t("company.transactionsImported", { count: row.rowCount }),
      href: "/transactions",
    })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 5);
  return (
    <CompanyOverview
      wallets={wallets}
      performance={reportOverview.performance}
      pendingReviewCount={reportOverview.pendingReviewCount}
      overdue={overdue}
      events={events}
      summaries={invoiceOutstanding(
        activeInvoices.map((record) => record.invoice),
        asOf,
      )}
      asOf={asOf}
    />
  );
}
