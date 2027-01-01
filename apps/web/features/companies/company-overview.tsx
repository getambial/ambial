"use client";

import { rich } from "@/i18n/rich";
import { t } from "@/i18n";

import { deserializeMoney } from "@ambial/core/money";
import { ArrowRight, CircleAlert, Upload } from "lucide-react";
import Link from "next/link";
import { MoneyAmount } from "@/components/money/money-amount";
import { Badge, ButtonLink, Card, CardHeader, CardTitle, PageHeader } from "@/components/ui";
import { walletHref } from "@/features/bank-accounts/wallet-table";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { hasCompanyPermission } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
import { CompanyPage } from "@/features/shell/company-page";
import type { CompanyReport } from "@/lib/reports";
import type { ImportedWallet } from "@/lib/statement-import";
import type { InvoiceOutstanding } from "./invoice-outstanding";
import { OutstandingAmounts, PeriodPerformance } from "./overview-finances";
import type { overviewInvoices, OverviewEvent } from "./overview-invoices";

export function CompanyOverview({
  summaries,
  wallets,
  performance,
  pendingReviewCount,
  overdue,
  events,
  asOf,
}: {
  summaries: InvoiceOutstanding[];
  wallets: ImportedWallet[];
  performance: CompanyReport["performance"];
  pendingReviewCount: number;
  overdue: ReturnType<typeof overviewInvoices>["overdue"];
  events: OverviewEvent[];
  asOf: string;
}) {
  const { path, companyId } = useCompany();
  const { pendingReviewCount: totalPending = 0, capabilities } = useShell();
  const canWriteBooks = hasCompanyPermission(capabilities.role, "bookkeeping.write");
  const total = wallets.reduce((count, wallet) => count + wallet.rowCount, 0);
  const reviewCount = Math.max(totalPending, pendingReviewCount);
  return (
    <CompanyPage>
      <PageHeader
        title={t("company.overview")}
        actions={
          total && canWriteBooks ? (
            <ButtonLink
              href={path("/bank-accounts/import")}
              size="sm"
              variant={reviewCount > 0 ? "secondary" : "primary"}
              leadingIcon={<Upload />}
            >
              {t("company.importStatement")}
            </ButtonLink>
          ) : undefined
        }
      />
      <div className="grid gap-6">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-lg border border-border bg-subtle px-6 py-4">
          <div className="min-w-0">
            <p className="text-body font-medium text-foreground">
              {reviewCount > 0
                ? t("company.transactionsNeedReview", { count: reviewCount })
                : total
                  ? t("company.transactionsImported", { count: total })
                  : t("company.noStatementsImported")}
            </p>
            <p className="mt-1 max-w-[64ch] text-caption text-muted-foreground">
              {total
                ? t("company.walletCount", { count: wallets.length })
                : canWriteBooks
                  ? t("company.statementImportHint")
                  : t("company.statementImportHintViewer")}
            </p>
          </div>
          {reviewCount > 0 ? (
            <ButtonLink
              href={path("/transactions?view=review")}
              variant="primary"
              trailingIcon={<ArrowRight />}
            >
              {t("company.reviewTransactions")}
            </ButtonLink>
          ) : total ? (
            <ButtonLink
              href={path("/transactions")}
              variant="secondary"
              trailingIcon={<ArrowRight />}
            >
              {t("company.viewTransactions")}
            </ButtonLink>
          ) : canWriteBooks ? (
            <ButtonLink
              href={path("/bank-accounts/import")}
              variant="primary"
              leadingIcon={<Upload />}
            >
              {t("company.importStatement")}
            </ButtonLink>
          ) : null}
        </div>
        <section aria-labelledby="money-available-heading">
          <h2 id="money-available-heading" className="mb-3 text-body font-medium text-foreground">
            {t("company.moneyAvailable")}
          </h2>
          {wallets.length ? (
            <ul className="m-0 grid list-none gap-px overflow-hidden rounded-lg border border-border bg-border p-0 sm:grid-cols-2">
              {wallets.map((wallet) => (
                <li key={walletHref(companyId, wallet)} className="min-w-0 sm:odd:last:col-span-2">
                  <Link
                    href={walletHref(companyId, wallet)}
                    className="group flex h-full flex-col bg-card p-6 text-foreground no-underline transition-colors hover:bg-subtle focus-visible:relative focus-visible:z-10 focus-visible:outline-offset-[-3px]"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-body font-medium group-hover:underline">
                        {wallet.account}
                      </span>
                      <span className="text-caption text-muted-foreground">{wallet.currency}</span>
                    </div>
                    <p className="mt-2 overflow-x-auto text-display font-medium tracking-[-0.03em] tabular-nums">
                      {wallet.latestBalance ? (
                        <MoneyAmount value={deserializeMoney(wallet.latestBalance)} />
                      ) : (
                        <>
                          <span aria-hidden="true">–</span>
                          <span className="sr-only">{t("company.balanceUnavailable")}</span>
                        </>
                      )}
                    </p>
                    <p className="mt-auto pt-3 text-caption text-muted-foreground">
                      {wallet.latestBalance
                        ? t("company.statementBalanceAt", {
                            date: formatDate(
                              wallet.latestBalanceSource === "api" && wallet.latestBalanceObservedAt
                                ? wallet.latestBalanceObservedAt.slice(0, 10)
                                : (wallet.latestDate ??
                                    wallet.latestBalanceObservedAt?.slice(0, 10) ??
                                    asOf),
                            ),
                          })
                        : t("company.walletOrderUnconfirmed")}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <Card className="p-5 text-body text-muted-foreground">{t("company.walletsEmpty")}</Card>
          )}
        </section>
        <div className="grid min-w-0 items-start gap-6 xl:grid-cols-[minmax(0,1.55fr)_minmax(300px,1fr)]">
          <div className="grid min-w-0 content-start gap-6">
            <OutstandingAmounts summaries={summaries} asOf={asOf} />
            <PeriodPerformance
              performance={performance}
              pendingCount={pendingReviewCount}
              asOf={asOf}
            />
          </div>
          <div className="grid min-w-0 content-start gap-6">
            {overdue.length > 0 && (
              <Card tone="warning">
                <CardHeader tone="warning">
                  <div className="flex items-center gap-2">
                    <CircleAlert aria-hidden="true" className="size-4 text-warning" />
                    <CardTitle>{t("company.needsAttention")}</CardTitle>
                  </div>
                  <Badge tone="warning">{overdue.length}</Badge>
                </CardHeader>
                <ul className="m-0 grid list-none divide-y divide-warning/15 p-0">
                  {overdue.map((row) => (
                    <li key={row.id} className="grid gap-1.5 px-5 py-3.5">
                      <p>
                        {rich("company.invoiceOverdue", {
                          number: row.number,
                          date: formatDate(row.dueDate),
                          amount: <MoneyAmount value={row.amount} />,
                        })}
                      </p>
                      <Link
                        className="text-caption font-medium text-foreground underline underline-offset-4"
                        href={path(`/invoices?invoice=${row.id}`)}
                        prefetch={false}
                      >
                        {t("company.openInvoice")}
                      </Link>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            <Card>
              <CardHeader>
                <CardTitle>{t("company.statementCoverage")}</CardTitle>
              </CardHeader>
              {wallets.length ? (
                <ul className="m-0 grid list-none divide-y divide-border/70 p-0">
                  {wallets.map((wallet) => (
                    <li key={walletHref(companyId, wallet)} className="grid gap-2 px-5 py-3.5">
                      <Link
                        className="text-body font-medium hover:underline"
                        href={walletHref(companyId, wallet)}
                      >
                        {wallet.account} · {wallet.currency}
                      </Link>
                      <div className="flex flex-wrap items-center justify-between gap-2 text-caption">
                        <span className="text-muted-foreground">
                          {wallet.earliestDate && wallet.latestDate
                            ? t("company.dateRange", {
                                from: formatDate(wallet.earliestDate),
                                to: formatDate(wallet.latestDate),
                              })
                            : t("banking.noTransactionsYet")}
                        </span>
                        <Badge>{t("company.transactionCount", { count: wallet.rowCount })}</Badge>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-5 py-4 text-caption text-muted-foreground">
                  {t("company.noStatementDatesYet")}
                </p>
              )}
              {wallets.length > 0 && (
                <p className="border-t border-border/70 px-5 py-2.5 text-caption text-muted-foreground">
                  {t("company.statementCoverageHint")}
                </p>
              )}
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>{t("company.recentActivity")}</CardTitle>
              </CardHeader>
              {events.length ? (
                <ol className="m-0 grid list-none divide-y divide-border/70 px-5">
                  {events.map((event) => (
                    <li
                      key={event.at + event.href + event.text}
                      className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3"
                    >
                      <Link
                        className="text-body text-foreground hover:underline focus-visible:underline"
                        href={path(event.href)}
                        prefetch={false}
                      >
                        {event.text}
                      </Link>
                      <span className="text-caption text-muted-foreground">
                        {formatDate(event.at)}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="px-5 py-4 text-caption text-muted-foreground">
                  {t("company.noActivityYet")}
                </p>
              )}
            </Card>
          </div>
        </div>
      </div>
    </CompanyPage>
  );
}
