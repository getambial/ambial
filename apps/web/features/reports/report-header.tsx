"use client";
import { Download, Lock } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { Badge, Button, buttonVariants, PageTabs } from "@/components/ui";
import { LockPeriodDialog } from "@/features/companies/lock-period-dialog";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { isActionAllowed, isFeatureActive } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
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
  const { company, capabilities } = useShell();
  const pathname = usePathname();
  const router = useRouter();
  const [locking, setLocking] = useState(false);
  const lockDate = company.lockDate ?? null;
  const targetDate = asOf ?? period.to;
  const canLockPeriod =
    isActionAllowed(capabilities.periodLock.manage) && (!lockDate || targetDate > lockDate);

  const showVatReturn = isFeatureActive(capabilities.vat.report);
  const showDirectorLoans = isFeatureActive(capabilities.directorLoans.report);
  const viewingHistoricalVat =
    pathname === path("/reports/vat-return") && capabilities.vat.report.status === "historical";
  const viewingHistoricalLoans =
    pathname === path("/reports/director-loans") &&
    capabilities.directorLoans.report.status === "historical";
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
        <div className="flex flex-wrap items-center gap-2.5">
          <h1>{t("reports.reports")}</h1>
          {viewingHistoricalVat || viewingHistoricalLoans ? (
            <Badge tone="neutral">{t("reports.historicalReportBadge")}</Badge>
          ) : null}
          {lockDate ? (
            <Link href={path("/settings#lock-date")} className="no-underline">
              <Badge tone="accent">
                <Lock className="size-3" aria-hidden="true" />
                {t("company.lockDateStatusLocked", { date: formatDate(lockDate) })}
              </Badge>
            </Link>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canLockPeriod ? (
            <Button
              size="sm"
              variant="ghost"
              leadingIcon={<Lock />}
              onClick={() => setLocking(true)}
            >
              {t("company.lockDateLockUpToAction", { date: formatDate(targetDate) })}
            </Button>
          ) : null}
          <a
            href={exportHref}
            download
            className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "no-underline")}
          >
            <Download aria-hidden="true" />
            <span>{t("reportExport.exportAccountantPack")}</span>
          </a>
        </div>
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
      {locking ? (
        <LockPeriodDialog
          currentLockDate={lockDate}
          targetLockDate={targetDate}
          onClose={() => setLocking(false)}
          onUpdated={() => {
            setLocking(false);
            router.refresh();
          }}
        />
      ) : null}
    </header>
  );
}
