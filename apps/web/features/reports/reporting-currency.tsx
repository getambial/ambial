"use client";

import Link from "next/link";
import {
  Disclosure,
  Feedback,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui";
import { useCompany } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { ProfitAndLossReport, ReportPeriod } from "@/lib/reports";
import { ReportAmount } from "./report-tables";
import { ReportReviewWarning } from "./report-review-warning";

type Props = Pick<
  ProfitAndLossReport,
  "valuation" | "approvedTransactions" | "issuedInvoices" | "otherIncome" | "pendingReviewCount"
> & { period: ReportPeriod };
type Entry = NonNullable<ProfitAndLossReport["valuation"]>["entries"][number];

export function ReportingCurrency({
  valuation,
  approvedTransactions,
  issuedInvoices,
  otherIncome = [],
  pendingReviewCount,
  period,
}: Props) {
  const { path } = useCompany();
  if (!valuation) return null;
  const foreignEntries = valuation.entries.filter(
    (entry) => entry.amount.currency !== valuation.currency,
  );
  if (!foreignEntries.length) return null;

  const invoicesById = new Map(issuedInvoices.map((invoice) => [invoice.id, invoice]));
  const otherIncomeById = new Map(otherIncome.map((entry) => [entry.id, entry]));
  const bankExpensesById = new Map<string, Props["approvedTransactions"][number]>();
  const personalExpensesById = new Map<string, Props["approvedTransactions"][number]>();
  for (const expense of approvedTransactions) {
    if (expense.personalExpenseId) personalExpensesById.set(expense.personalExpenseId, expense);
    else bankExpensesById.set(expense.transactionId, expense);
  }
  function source(entry: Entry) {
    if (entry.kind === "invoice") {
      const invoice = invoicesById.get(entry.id);
      return {
        label: invoice?.number ?? t("reportDetails.invoiceSource"),
        href: path(`/invoices?invoice=${encodeURIComponent(entry.id)}`),
      };
    }
    if (entry.kind === "other-income") {
      const income = otherIncomeById.get(entry.id);
      return {
        label: income?.note ?? income?.description ?? t("reportDetails.otherIncomeSource"),
        href: path(`/transactions?item=${encodeURIComponent(entry.id)}`),
      };
    }
    const personal = entry.kind === "personal-expense";
    const expense = (personal ? personalExpensesById : bankExpensesById).get(entry.id);
    return {
      label:
        expense?.expenseDescription ?? expense?.description ?? t("reportDetails.expenseSource"),
      href: path(
        `/transactions?${personal ? "personalExpense" : "item"}=${encodeURIComponent(entry.id)}`,
      ),
    };
  }
  return (
    <section className="grid gap-3" aria-labelledby="reporting-currency-heading">
      <h2 id="reporting-currency-heading">
        {t("reportDetails.reportingCurrencyTitle", { currency: valuation.currency })}
      </h2>
      <p className="text-caption text-muted-foreground">
        {t("reportDetails.reportingCurrencyScope", { currency: valuation.currency })}
      </p>
      <ReportReviewWarning count={pendingReviewCount} period={period} />
      {valuation.missingCount > 0 ? (
        <Feedback tone="warning" title={t("reportDetails.missingRatesTitle")}>
          {t("reportDetails.missingRates", { count: valuation.missingCount })}
        </Feedback>
      ) : null}
      <Table
        aria-label={t("reportDetails.reportingCurrencyTitle", { currency: valuation.currency })}
      >
        <TableHeader>
          <TableRow>
            <TableHead>{t("reports.currency")}</TableHead>
            <TableHead align="end">{t("reports.income")}</TableHead>
            <TableHead align="end">{t("reports.expenses")}</TableHead>
            <TableHead align="end">{t("reports.profitLoss")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>{valuation.currency}</TableCell>
            <TableCell align="end">
              <ReportAmount value={valuation.income} />
            </TableCell>
            <TableCell align="end">
              <ReportAmount value={valuation.expenses} />
            </TableCell>
            <TableCell align="end" className="font-medium">
              <ReportAmount value={valuation.profit} />
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <Disclosure title={t("reportDetails.conversionDetails")}>
        <Table aria-label={t("reportDetails.conversionDetails")}>
          <TableHeader>
            <TableRow>
              <TableHead>{t("reports.source")}</TableHead>
              <TableHead>{t("reports.date")}</TableHead>
              <TableHead align="end">{t("reportDetails.originalAmount")}</TableHead>
              <TableHead align="end">
                {t("reportDetails.convertedAmount", { currency: valuation.currency })}
              </TableHead>
              <TableHead>{t("reportDetails.referenceRate")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {foreignEntries.map((entry) => {
              const record = source(entry);
              return (
                <TableRow key={`${entry.kind}-${entry.id}`}>
                  <TableCell>
                    <Link
                      href={record.href}
                      className="font-medium hover:underline focus-visible:underline"
                    >
                      {record.label}
                    </Link>
                  </TableCell>
                  <TableCell>{formatDate(entry.date)}</TableCell>
                  <TableCell align="end">
                    <ReportAmount value={entry.amount} />
                  </TableCell>
                  <TableCell align="end">
                    <ReportAmount value={entry.converted} />
                  </TableCell>
                  <TableCell>
                    {entry.rate ? (
                      <div className="grid gap-1 text-caption">
                        <a
                          href={entry.rate.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium text-foreground underline underline-offset-4"
                        >
                          {entry.rate.method && entry.rate.method !== "direct"
                            ? t("reportDetails.ecbDerivedRate", {
                                date: formatDate(entry.rate.date),
                              })
                            : t("reportDetails.ecbPublishedRate", {
                                date: formatDate(entry.rate.date),
                              })}
                        </a>
                        <span>
                          {entry.rate.method === "triangulated" && entry.rate.pivotCurrency
                            ? t("reportDetails.derivedTriangulatedRateUnits", {
                                baseCurrency: entry.rate.baseCurrency,
                                baseUnitsPerUnit: entry.rate.baseUnitsPerUnit,
                                currency: entry.rate.currency,
                                pivotCurrency: entry.rate.pivotCurrency,
                              })
                            : entry.rate.method === "inverse"
                              ? t("reportDetails.derivedRateUnits", {
                                  baseCurrency: entry.rate.baseCurrency,
                                  baseUnitsPerUnit: entry.rate.baseUnitsPerUnit,
                                  currency: entry.rate.currency,
                                })
                              : t("reportDetails.rateUnits", {
                                  baseCurrency: entry.rate.baseCurrency,
                                  baseUnitsPerUnit: entry.rate.baseUnitsPerUnit,
                                  currency: entry.rate.currency,
                                })}
                        </span>
                        {entry.rate.method &&
                        entry.rate.method !== "direct" &&
                        entry.rate.legs?.length ? (
                          <span className="text-muted-foreground">
                            {entry.rate.legs
                              .map((leg) => `1 ${leg.from} = ${leg.rate} ${leg.to}`)
                              .join(" · ")}
                          </span>
                        ) : null}
                      </div>
                    ) : (
                      <span className="text-caption text-warning">
                        {t("reportDetails.missingRate")}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Disclosure>
    </section>
  );
}
