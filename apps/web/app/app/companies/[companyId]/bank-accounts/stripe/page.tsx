import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { StripePayoutImport } from "@/features/bank-accounts/stripe-payout-import";
import { t } from "@/i18n";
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
