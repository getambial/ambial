"use client";
import Link from "next/link";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import {
  Table,
  TableRow,
  TableHead,
  TableHeader,
  TableBody,
  TableCell,
  NativeSelect,
  Disclosure,
} from "@/components/ui";
import { useCompany } from "@/features/shell/shell-context";
import { formatDate } from "@/lib/format";
import { t } from "@/i18n";
import type { ProfitAndLossReport, ReportPeriod } from "@/lib/reports";
import { ReportAmount } from "./report-tables";
import { ReportingCurrency } from "./reporting-currency";
import { ReportReviewWarning } from "./report-review-warning";

export function ProfitAndLoss({
  performance,
  approvedTransactions,
  spending,
  pendingReviewCount,
  issuedInvoices,
  otherIncome = [],
  valuation,
  currency,
  category,
  period,
}: ProfitAndLossReport & {
  period: ReportPeriod;
  currency?: string;
  category?: string;
}) {
  const { path } = useCompany(),
    params = useSearchParams(),
    router = useRouter(),
    pathname = usePathname();
  const hasReportingCurrency =
    valuation?.entries.some((entry) => entry.amount.currency !== valuation.currency) ?? false;
  const totals = performance.filter((r) => !currency || r.currency === currency);
  const groups = spending.filter((row) => !currency || row.amount.currency === currency);
  const categories = new Map(groups.map((row) => [row.categoryId, row.categoryName]));
  const expensesByCategory = new Map<string, typeof approvedTransactions>();
  const groupKey = (id: string, code: string) => JSON.stringify([id, code]);
  for (const expense of approvedTransactions) {
    const key = groupKey(expense.category, expense.amount.currency);
    const rows = expensesByCategory.get(key) ?? [];
    rows.push(expense);
    expensesByCategory.set(key, rows);
  }
  const visibleGroups = groups.filter((row) => !category || row.categoryId === category);
  const sales = issuedInvoices.filter((row) => !currency || row.amount.currency === currency);
  const directIncome = otherIncome.filter((row) => !currency || row.amount.currency === currency);
  function setFilter(key: string, value: string) {
    const query = new URLSearchParams(params.toString());
    if (value) query.set(key, value);
    else query.delete(key);
    if (key === "currency") query.delete("category");
    router.push(`${pathname}?${query.toString()}`, { scroll: false });
  }
  return (
    <div className="grid gap-8">
      <ReportingCurrency
        period={period}
        valuation={valuation}
        approvedTransactions={approvedTransactions}
        issuedInvoices={issuedInvoices}
        otherIncome={otherIncome}
        pendingReviewCount={pendingReviewCount}
      />
      <section className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {hasReportingCurrency ? (
            <h2>{t("reportDetails.originalCurrencies")}</h2>
          ) : (
            <p className="text-caption text-muted-foreground">
              {t("reports.issuedSalesAndRecordedExpensesForThisPeriod")}
            </p>
          )}
          <NativeSelect
            id="profit-currency"
            aria-label={t("reports.currency")}
            value={currency ?? ""}
            className="w-auto"
            onChange={(e) => setFilter("currency", e.target.value)}
          >
            <option value="">{t("reportDetails.allCurrencies")}</option>
            {performance.map((r) => (
              <option key={r.currency}>{r.currency}</option>
            ))}
          </NativeSelect>
        </div>
        {pendingReviewCount > 0 && !hasReportingCurrency ? (
          <ReportReviewWarning count={pendingReviewCount} period={period} compact />
        ) : hasReportingCurrency ? (
          <p className="text-caption text-muted-foreground">
            {t("reports.issuedSalesAndRecordedExpensesForThisPeriod")}
          </p>
        ) : null}
        {totals.length ? (
          <Table aria-label={t("reports.profitAndLoss")}>
            <TableHeader>
              <TableRow>
                <TableHead>{t("reports.currency")}</TableHead>
                <TableHead align="end">{t("reports.income")}</TableHead>
                <TableHead align="end">{t("reports.expenses")}</TableHead>
                <TableHead align="end">{t("reports.profitLoss")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {totals.map((row) => (
                <TableRow key={row.currency}>
                  <TableCell>{row.currency}</TableCell>
                  <TableCell align="end">
                    <ReportAmount value={row.income} />
                  </TableCell>
                  <TableCell align="end">
                    <ReportAmount value={row.expenses} />
                  </TableCell>
                  <TableCell align="end" className="font-medium">
                    <ReportAmount value={row.profit} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="text-body text-muted-foreground">{t("reports.noActivityInPeriod")}</p>
        )}
      </section>
      <section className="grid gap-3">
        <h2>{t("reportDetails.issuedInvoices")}</h2>
        {sales.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("reports.item")}</TableHead>
                <TableHead>{t("reports.date")}</TableHead>
                <TableHead align="end">{t("reports.income")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sales.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <Link
                      className="font-medium hover:underline"
                      href={path(`/invoices?invoice=${encodeURIComponent(r.id)}`)}
                    >
                      {r.number}
                    </Link>
                  </TableCell>
                  <TableCell>{formatDate(r.date)}</TableCell>
                  <TableCell align="end">
                    <ReportAmount value={r.amount} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p>{t("reports.noSalesIssuedForThisPeriod")}</p>
        )}
      </section>
      {directIncome.length > 0 && (
        <section className="grid gap-3">
          <h2>{t("reportDetails.otherIncome")}</h2>
          <Table aria-label={t("reportDetails.otherIncome")}>
            <TableHeader>
              <TableRow>
                <TableHead>{t("reports.item")}</TableHead>
                <TableHead>{t("reports.date")}</TableHead>
                <TableHead align="end">{t("reports.income")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {directIncome.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    <Link
                      className="font-medium hover:underline focus-visible:underline"
                      href={path(`/transactions?item=${encodeURIComponent(row.id)}`)}
                    >
                      {row.note ?? row.description}
                    </Link>
                  </TableCell>
                  <TableCell>{formatDate(row.date)}</TableCell>
                  <TableCell align="end">
                    <ReportAmount value={row.amount} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      )}
      <section id="expenses" className="grid gap-3 scroll-mt-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>{t("reports.approvedTransactions")}</h2>
          <NativeSelect
            aria-label={t("reportDetails.category")}
            value={category ?? ""}
            onChange={(e) => setFilter("category", e.target.value)}
          >
            <option value="">{t("reportDetails.allCategories")}</option>
            {[...categories].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </NativeSelect>
        </div>
        {visibleGroups.map((group) => {
          const key = groupKey(group.categoryId, group.amount.currency);
          return (
            <Disclosure
              key={key}
              open={category ? true : undefined}
              title={
                <span className="flex items-center justify-between gap-3">
                  <span>{group.categoryName}</span>
                  <ReportAmount value={group.amount} />
                </span>
              }
            >
              <Table aria-label={group.categoryName}>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("reports.item")}</TableHead>
                    <TableHead>{t("reports.date")}</TableHead>
                    <TableHead align="end">{t("reports.expenses")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {expensesByCategory.get(key)?.map((row) => (
                    <TableRow key={row.transactionId}>
                      <TableCell>
                        <Link
                          className="font-medium hover:underline focus-visible:underline"
                          href={path(
                            "/transactions?" +
                              (row.personalExpenseId ? "personalExpense=" : "item=") +
                              encodeURIComponent(row.personalExpenseId ?? row.transactionId),
                          )}
                        >
                          {row.expenseDescription ?? row.description}
                        </Link>
                        {row.personalExpenseId && (
                          <div className="text-caption text-muted-foreground">
                            {t("reports.paidPersonally")}
                          </div>
                        )}
                        {!row.personalExpenseId && BigInt(row.amount.minorUnits) < 0n && (
                          <div className="text-caption text-muted-foreground">
                            {t("reportDetails.expenseRefundNote")}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>{formatDate(row.date)}</TableCell>
                      <TableCell align="end">
                        <ReportAmount value={row.amount} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Disclosure>
          );
        })}
        {!visibleGroups.length && (
          <p className="text-muted-foreground">{t("reportDetails.noMatches")}</p>
        )}
      </section>
    </div>
  );
}
