"use client";
import { Download } from "lucide-react";
import { usePathname } from "next/navigation";
import { buttonVariants, PageTabs } from "@/components/ui";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { isSoleTrader } from "@/lib/business-profile";
import type { ReportPeriod } from "@/lib/reports";
import { cn } from "@/lib/utils";

const basePages = [
  ["", "company.overview"],
  ["/profit-and-loss", "reports.profitAndLoss"],
  ["/balance-sheet", "reports.balanceSheet"],
  ["/director-loans", "reports.directorLoans"],
  ["/bank-statements", "reports.bankStatements"],
] as const;

export function ReportHeader({
  period,
  currency,
  wallet,
  asOf,
}: {
  period: ReportPeriod;
  currency?: string | null;
  wallet?: string | null;
  asOf?: string;
}) {
  const { path } = useCompany();
  const { company } = useShell();
  const pathname = usePathname();
  const showVatReturn =
    company.businessProfile?.countryCode === "GB" || Boolean(company.vatSettings?.registered);
  const showDirectorLoans = !isSoleTrader(company.businessProfile);
  const pages = [
    basePages[0],
    basePages[1],
    basePages[2],
    ...(showVatReturn ? ([["/vat-return", "reports.vatReturn"]] as const) : []),
    ...(showDirectorLoans ? [basePages[3]] : []),
    basePages[4],
  ] as const;
  const exportQuery = new URLSearchParams({ from: period.from, to: period.to });
  const exportHref = path(`/reports/export?${exportQuery}`);
  return (
    <header className="mb-5 grid min-w-0 gap-3 print:hidden">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1>{t("reports.reports")}</h1>
        <a
          href={exportHref}
          download
          className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "no-underline")}
        >
          <Download aria-hidden="true" />
          <span>{t("reportExport.exportAccountantPack")}</span>
        </a>
      </div>
      <PageTabs
        label={t("reports.reports")}
        items={pages.map(([slug, label]) => {
          const dest = path(`/reports${slug}`);
          const q = new URLSearchParams({ from: period.from, to: period.to });
          if (currency) q.set("currency", currency);
          if (wallet) q.set("wallet", wallet);
          if (slug === "/balance-sheet" || slug === "/director-loans")
            q.set("asOf", asOf ?? period.to);
          return { href: `${dest}?${q}`, label: t(label), active: pathname === dest };
        })}
      />
    </header>
  );
}
