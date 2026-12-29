import { t } from "@/i18n";
import type { ReactNode } from "react";

import { ShellProvider, type ShellCompany } from "./shell-context";
import { Sidebar } from "./sidebar";

export function CompanyShell({
  company,
  companies,
  email,
  pendingReviewCount = 0,
  isDemo = false,
  children,
}: {
  company: ShellCompany;
  companies: { id: string; name: string }[];
  email: string;
  pendingReviewCount?: number;
  isDemo?: boolean;
  children: ReactNode;
}) {
  return (
    <ShellProvider value={{ company, companies, email, pendingReviewCount }}>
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
          {isDemo ? (
            <div
              role="status"
              className="border-b border-border bg-subtle px-5 py-2 text-caption text-muted-foreground sm:px-8 print:hidden"
            >
              {t("company.demoWorkspaceBanner", { companyName: company.name })}
            </div>
          ) : null}
          {children}
        </main>
      </div>
    </ShellProvider>
  );
}
