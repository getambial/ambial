import { locale, t } from "@/i18n";
import { deserializeMoney } from "@ambial/core/money";
import type { CompanyReport } from "@/lib/reports";
import Link from "next/link";

import type { InvoiceOutstanding } from "./invoice-outstanding";
import { MoneyAmount } from "@/components/money/money-amount";
import { Card, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useCompany } from "@/features/shell/shell-context";
import { formatDate } from "@/lib/format";

export function PeriodPerformance({
  performance,
  pendingCount,
  asOf,
}: {
  performance: CompanyReport["performance"];
  pendingCount: number;
  asOf: string;
}) {
  const { path } = useCompany();
  const month = new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(asOf));
  return (
    <Card aria-labelledby="period-performance-heading">
      <CardHeader>
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <CardTitle id="period-performance-heading">{t("company.periodPerformance")}</CardTitle>
          <span className="text-caption text-muted-foreground">{month}</span>
        </div>
        <Link
          href={path("/reports/profit-and-loss")}
          className="text-caption font-medium text-foreground underline underline-offset-4"
        >
          {t("company.viewProfitAndLoss")}
        </Link>
      </CardHeader>
      {performance.length ? (
        <Table aria-label={t("company.periodPerformance")}>
          <TableHeader>
            <TableRow>
              <TableHead>
                <span className="sr-only">{t("company.measure")}</span>
              </TableHead>
              {performance.map(({ currency }) => (
                <TableHead key={currency} align="end">
                  {currency}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(
              [
                ["income", t("company.income")],
                ["expenses", t("company.expenses")],
                ["profit", t("company.profitLoss")],
              ] as const
            ).map(([field, label]) => (
              <TableRow
                key={field}
                className={field === "profit" ? "font-semibold text-foreground" : undefined}
              >
                <TableCell>{label}</TableCell>
                {performance.map((row) => (
                  <TableCell key={row.currency} align="end">
                    <MoneyAmount value={deserializeMoney(row[field])} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <p className="p-5 text-body text-muted-foreground">{t("company.performanceEmpty")}</p>
      )}
      <CardFooter className="py-2.5">
        <p className="text-caption text-muted-foreground">
          {pendingCount
            ? t("company.partialFigures", { count: pendingCount })
            : t("company.performanceScopeHint")}
        </p>
      </CardFooter>
    </Card>
  );
}

export function OutstandingAmounts({
  summaries,
  asOf,
}: {
  summaries: InvoiceOutstanding[];
  asOf: string;
}) {
  const { path } = useCompany();
  return (
    <Card aria-labelledby="outstanding-heading">
      <CardHeader>
        <CardTitle id="outstanding-heading">{t("company.outstandingInvoices")}</CardTitle>
        <span className="text-caption text-muted-foreground">
          {t("company.asAtDate", { date: formatDate(asOf) })}
        </span>
      </CardHeader>
      {summaries.length === 0 ? (
        <div className="grid gap-2 p-5">
          <p className="text-body text-muted-foreground">{t("company.noIssuedInvoices")}</p>
          <Link
            href={path("/invoices")}
            className="text-body font-medium text-foreground underline underline-offset-4"
          >
            {t("company.openInvoices")}
          </Link>
        </div>
      ) : (
        <Table aria-label={t("company.outstandingInvoices")}>
          <TableHeader>
            <TableRow>
              <TableHead>{t("company.currency")}</TableHead>
              <TableHead align="end">{t("company.customersOweYou")}</TableHead>
              <TableHead align="end">{t("company.overdue")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {summaries.map((summary) => (
              <TableRow key={summary.currency}>
                <TableCell>
                  <Link
                    href={path("/invoices")}
                    className="font-medium text-foreground underline underline-offset-4"
                  >
                    {summary.currency}
                  </Link>
                </TableCell>
                <TableCell align="end">
                  <MoneyAmount value={summary.outstanding} />
                </TableCell>
                <TableCell align="end">
                  <MoneyAmount value={summary.overdue} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  );
}
