import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ButtonLink, EmptyState } from "@/components/ui";
import { StripePayoutImport } from "@/features/bank-accounts/stripe-payout-import";
import { CompanyPage } from "@/features/shell/company-page";
import { t } from "@/i18n";
import { hasCompanyPermission } from "@/lib/company-capabilities";
import { getCompany } from "@/server/companies";
import { getUser } from "@/server/session";
import { confirmStripePayoutsAction, previewStripePayoutsAction } from "./actions";

export const metadata: Metadata = { title: t("banking.stripePayoutsTitle") };

export default async function StripePayoutImportPage({
  params,
}: {
  params: Promise<{ companyId: string }>;
}) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const company = await getCompany(user.id, companyId);
  if (!company) notFound();
  if (!company.role || !hasCompanyPermission(company.role, "bookkeeping.write")) {
    return (
      <CompanyPage>
        <EmptyState
          className="rounded-lg border border-border"
          title={t("banking.importPermissionTitle")}
          description={t("banking.importPermissionDescription")}
          action={
            <ButtonLink href={`/app/companies/${company.id}/bank-accounts`} variant="secondary">
              {t("banking.backToBankAccounts")}
            </ButtonLink>
          }
        />
      </CompanyPage>
    );
  }
  return (
    <StripePayoutImport
      companyId={company.id}
      companyName={company.name}
      actions={{
        preview: previewStripePayoutsAction.bind(null, company.id),
        confirm: confirmStripePayoutsAction.bind(null, company.id),
      }}
    />
  );
}
