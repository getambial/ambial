import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";

import { CompanyShell } from "@/features/shell/company-shell";
import { getCompany, listCompanies } from "@/server/companies";
import { loadCompanyCapabilities } from "@/server/company-capabilities";
import { countPendingReview } from "@/server/expenses";
import { getUser } from "@/server/session";

export default async function CompanyLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ companyId: string }>;
}) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const company = await getCompany(user.id, companyId);
  if (!company) notFound();
  const [companies, pendingReviewCount, capabilities] = await Promise.all([
    listCompanies(user.id),
    countPendingReview(user.id, companyId),
    loadCompanyCapabilities(user.id, companyId),
  ]);
  return (
    <CompanyShell
      company={company}
      companies={companies}
      email={user.email}
      pendingReviewCount={pendingReviewCount}
      capabilities={capabilities ?? undefined}
    >
      {children}
    </CompanyShell>
  );
}
