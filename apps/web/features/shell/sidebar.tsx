"use client";

import { t } from "@/i18n";

import Link from "next/link";

import { AmbialLogo } from "@/components/brand/ambial-logo";
import { CompanyNavigation } from "./company-navigation";
import { CompanySwitcher } from "./company-switcher";
import { useShell } from "./shell-context";
import { SignOutButton } from "./sign-out-button";

/** The company sidebar. The same content is fixed on wide screens and a drawer on narrow ones. */
export function Sidebar() {
  const { email } = useShell();
  return (
    <div className="flex h-full min-h-0 flex-col px-3 pt-5 pb-3">
      <Link href="/app" aria-label={t("company.ambialHome")} className="mb-6 self-start px-3">
        <AmbialLogo width={104} />
      </Link>
      <CompanySwitcher />
      <div className="mt-4 min-h-0 flex-1 overflow-y-auto">
        <CompanyNavigation />
      </div>
      <div className="mt-3 flex items-center gap-1 border-t border-border pt-3 pl-1">
        <Link
          href="/app/account"
          aria-label={t("account.accountSettingsLabel", { email })}
          title={email}
          className="min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-caption text-muted-foreground transition-colors hover:bg-selection/70 hover:text-foreground"
        >
          {email}
        </Link>
        <SignOutButton iconOnly />
      </div>
    </div>
  );
}
