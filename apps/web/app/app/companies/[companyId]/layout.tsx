import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";

import { CompanyShell } from "@/features/shell/company-shell";
import { listCompanies } from "@/server/companies";
import { loadCompanyWithCapabilities } from "@/server/company-capabilities";
import { countPendingReview } from "@/server/expenses";
import { listCompanyParties } from "@/server/parties";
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
  const loaded = await loadCompanyWithCapabilities(user.id, companyId);
  if (!loaded) notFound();
  const [companies, pendingReviewCount, parties] = await Promise.all([
    listCompanies(user.id),
    countPendingReview(user.id, companyId),
    listCompanyParties(user.id, companyId, { includeArchived: true }),
  ]);
  return (
    <CompanyShell
      company={loaded.company}
      companies={companies}
      email={user.email}
      currentUserId={user.id}
      parties={parties}
      pendingReviewCount={pendingReviewCount}
      capabilities={loaded.capabilities}
    >
      {children}
    </CompanyShell>
  );
}
