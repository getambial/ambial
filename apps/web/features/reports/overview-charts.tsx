"use client";

import { deserializeMoney, moneyDecimal, type SerializedMoney } from "@ambial/core/money";
import Link from "next/link";
import { formatMoney } from "@/components/money/format-money";
import { BarChart, LineChart } from "@/components/ui";
import { locale, t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { ReportOverview } from "@/lib/reports";

function plotAmount(amount: SerializedMoney): number | null {
  const value = Number(moneyDecimal(deserializeMoney(amount)));
  return Number.isFinite(value) ? value : null;
}

function display(amount: SerializedMoney) {
  return formatMoney(deserializeMoney(amount));
}

export function MonthlyPerformance({ rows }: { rows: ReportOverview["monthly"] }) {
  return (
    <BarChart
      title={t("reports.overviewMonthly")}
      categoryHeading={t("reports.overviewMonth")}
      rows={rows}
      category={(row) =>
        new Intl.DateTimeFormat(locale, {
          month: "short",
          year: "numeric",
          timeZone: "UTC",
        }).format(new Date(`${row.month}-01T00:00:00Z`))
      }
      series={[
        {
          key: "income",
          label: t("reports.income"),
          tone: "accent",
          value: (row) => plotAmount(row.income),
          display: (row) => display(row.income),
        },
        {
          key: "expenses",
          label: t("reports.expenses"),
          tone: "secondary",
          value: (row) => plotAmount(row.expenses),
          display: (row) => display(row.expenses),
        },
      ]}
    />
  );
}

export function CategorySpending({
  rows,
  href,
}: {
  rows: ReportOverview["spending"];
  href: (categoryId: string) => string;
}) {
  const ranked = [...rows].sort((a, b) => {
    const difference = BigInt(b.amount.minorUnits) - BigInt(a.amount.minorUnits);
    return difference > 0n
      ? 1
      : difference < 0n
        ? -1
        : a.categoryName.localeCompare(b.categoryName);
  });
  const [first] = ranked;
  if (!first) {
    return <p className="text-caption text-muted-foreground">{t("controls.chartEmpty")}</p>;
  }
  const maximum = BigInt(first.amount.minorUnits);
  return (
    <ol className="grid gap-4" aria-label={t("reports.overviewSpending")}>
      {ranked.map((row) => {
        const amount = BigInt(row.amount.minorUnits);
        const width = maximum > 0n && amount > 0n ? Number((amount * 1000n) / maximum) / 10 : 0;
        return (
          <li key={row.categoryId}>
            <Link href={href(row.categoryId)} className="group grid gap-2 rounded-sm">
              <span className="flex items-baseline justify-between gap-3 text-body">
                <span className="group-hover:underline">{row.categoryName}</span>
                <span className="whitespace-nowrap font-medium tabular-nums">
                  {display(row.amount)}
                </span>
              </span>
              <span aria-hidden="true" className="h-2 overflow-hidden rounded-sm bg-muted">
                <span className="block h-full rounded-sm bg-data" style={{ width: `${width}%` }} />
              </span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}

export function WalletBalances({
  wallet,
}: {
  wallet: ReportOverview["wallets"][number] | undefined;
}) {
  return (
    <div className="grid gap-3">
      <LineChart
        title={t("reports.overviewWalletBalance")}
        categoryHeading={t("reports.date")}
        rows={wallet?.points ?? []}
        category={(row) => formatDate(row.date)}
        series={[
          {
            key: "balance",
            label: t("reports.balanceSheetAmount"),
            tone: "accent",
            value: (row) => (row.balance ? plotAmount(row.balance) : null),
            display: (row) =>
              row.balance
                ? row.observedDate
                  ? t("reports.overviewObservedBalance", {
                      amount: display(row.balance),
                      date: formatDate(row.observedDate),
                    })
                  : display(row.balance)
                : t("reports.notAvailable"),
          },
        ]}
      />
      <p className="text-caption text-muted-foreground">{t("reports.overviewBalanceScope")}</p>
    </div>
  );
}
