import { t } from "@/i18n";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { CompanySettings } from "@/features/companies/company-settings";
import { getCompany } from "@/server/companies";
import { loadCategories } from "@/server/categories";
import { loadSeller } from "@/server/invoices";
import { loadOpeningBalances } from "@/server/opening-balances";
import { loadPeriodLock } from "@/server/period-locks";
import { getUser } from "@/server/session";
import { saveCompanySettingsAction } from "./actions";

export const metadata: Metadata = { title: t("app.settingsTitle") };

export default async function CompanySettingsPage({
  params,
}: {
  params: Promise<{ companyId: string }>;
}) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const company = await getCompany(user.id, companyId);
  if (!company) notFound();
  const [seller, categories, openingBalances, periodLock] = await Promise.all([
    loadSeller(user.id, companyId),
    loadCategories(user.id, companyId),
    loadOpeningBalances(user.id, companyId),
    loadPeriodLock(user.id, companyId),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  return (
    <CompanySettings
      key={company.id}
      companyName={company.name}
      businessProfile={company.businessProfile}
      vatSettings={company.vatSettings}
      reportingCurrency={company.reportingCurrency}
      financialYearEnd={company.financialYearEnd}
      today={today}
      categories={categories}
      seller={seller}
      openingBalances={openingBalances}
      periodLock={periodLock}
      save={saveCompanySettingsAction.bind(null, companyId)}
    />
  );
}
