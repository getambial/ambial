import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";

import { type AccountSessionItem, AccountScreen } from "@/features/account/account-screen";
import { summarizeUserAgent } from "@/lib/session-device";
import { getAuth, getAuthEmailCapabilities } from "@/server/auth";
import { listCompanies } from "@/server/companies";
import { getCurrentSession } from "@/server/session";
import { revokeOtherSessionsAction, revokeSessionAction } from "./actions";

export default async function AccountPage() {
  await connection();
  const active = await getCurrentSession();
  if (!active) redirect("/app/login");

  const requestHeaders = await headers();
  const [companies, rawSessions] = await Promise.all([
    listCompanies(active.user.id),
    getAuth().api.listSessions({ headers: requestHeaders }),
  ]);

  const sessions: AccountSessionItem[] = rawSessions
    .map((item) => ({
      id: item.id,
      isCurrent: item.token === active.sessionToken,
      deviceLabel: summarizeUserAgent(item.userAgent),
      ipAddress: item.ipAddress?.trim() || null,
      createdAtIso: new Date(item.createdAt).toISOString(),
      expiresAtIso: new Date(item.expiresAt).toISOString(),
    }))
    .sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return b.createdAtIso.localeCompare(a.createdAtIso);
    });

  const firstCompany = companies[0];
  const backHref = firstCompany
    ? `/app/companies/${encodeURIComponent(firstCompany.id)}`
    : "/app/companies/new";
  const { emailConfigured } = getAuthEmailCapabilities();

  return (
    <AccountScreen
      user={{
        name: active.user.name,
        email: active.user.email,
        emailVerified: active.user.emailVerified,
      }}
      emailConfigured={emailConfigured}
      sessions={sessions}
      backHref={backHref}
      revokeSession={revokeSessionAction}
      revokeOtherSessions={revokeOtherSessionsAction}
    />
  );
}
