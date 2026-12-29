import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";

import { CompanyShell } from "@/features/shell/company-shell";
import { getCompany, listCompanies } from "@/server/companies";
import { DEMO_EMAIL, isDemoEnabled } from "@/server/demo";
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
  const [companies, pendingReviewCount] = await Promise.all([
    listCompanies(user.id),
    countPendingReview(user.id, companyId),
  ]);
  const isDemo = isDemoEnabled() && user.email === DEMO_EMAIL;
  return (
    <CompanyShell
      company={company}
      companies={companies}
      email={user.email}
      pendingReviewCount={pendingReviewCount}
      isDemo={isDemo}
    >
      {children}
    </CompanyShell>
  );
}
