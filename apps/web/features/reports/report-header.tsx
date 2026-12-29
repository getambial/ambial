"use client";
import { Download } from "lucide-react";
import { usePathname } from "next/navigation";
import { buttonVariants, PageTabs } from "@/components/ui";
import { useCompany } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import type { ReportPeriod } from "@/lib/reports";
import { cn } from "@/lib/utils";

const pages = [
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
  const pathname = usePathname();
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
