import type { ReactNode } from "react";
import { t } from "@/i18n";
import type { CompanyCapabilities } from "@/lib/company-capabilities";
import type { CompanyParty } from "@/lib/parties";

import { ShellProvider, type ShellCompany } from "./shell-context";
import { Sidebar } from "./sidebar";

export function CompanyShell({
  company,
  companies,
  email,
  currentUserId = "",
  parties = [],
  pendingReviewCount = 0,
  capabilities,
  children,
}: {
  company: ShellCompany;
  companies: { id: string; name: string }[];
  email: string;
  currentUserId?: string;
  parties?: CompanyParty[];
  pendingReviewCount?: number;
  capabilities?: CompanyCapabilities;
  children: ReactNode;
}) {
  return (
    <ShellProvider
      value={{
        company,
        companies,
        email,
        currentUserId,
        parties,
        pendingReviewCount,
        capabilities,
      }}
    >
      <div className="min-h-dvh bg-shell lg:grid lg:grid-cols-[var(--ctx-sidebar-width)_minmax(0,1fr)] print:block print:bg-white">
        <a
          href="#main"
          className="sr-only z-50 rounded-md bg-card px-4 py-3 focus:not-sr-only focus:fixed focus:top-4 focus:left-4 print:hidden"
        >
          {t("company.skipToContent")}
        </a>
        <aside
          aria-label={t("company.sidebar")}
          className="hidden lg:sticky lg:top-0 lg:block lg:h-dvh lg:border-r lg:border-border print:hidden"
        >
          <Sidebar />
        </aside>
        <main id="main" className="min-h-dvh min-w-0 bg-card print:min-h-0">
          {children}
        </main>
      </div>
    </ShellProvider>
  );
}
