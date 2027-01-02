"use client";

import { deserializeMoney } from "@ambial/core/money";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useOptimistic, useState, useTransition } from "react";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  ButtonLink,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  DateRangePicker,
  NativeSelect,
} from "@/components/ui";
import { CompanyPage } from "@/features/shell/company-page";
import { useCompany, useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { getPackDefaultCurrency } from "@/lib/company-capabilities";
import type { ReportOverview, ReportPeriod } from "@/lib/reports";
import { ReportHeader } from "./report-header";
import { ReportReviewWarning } from "./report-review-warning";
import { CategorySpending, MonthlyPerformance, WalletBalances } from "./overview-charts";

type Props = { report: ReportOverview; today: string; initialCurrency?: string };

export function ReportOverviewScreen(props: Props) {
  const params = useSearchParams();
  return <OverviewContent key={`${params.toString()}-${props.initialCurrency ?? ""}`} {...props} />;
}

function OverviewContent({ report, today, initialCurrency }: Props) {
  const { path } = useCompany();
  const { company, capabilities } = useShell();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [period, setPeriod] = useOptimistic(report.period);
  const currencies = [
    ...new Set([
      ...report.performance.map((row) => row.currency),
      ...report.monthly.map((row) => row.currency),
      ...report.spending.map((row) => row.amount.currency),
      ...report.wallets.map((row) => row.currency),
    ]),
  ].sort();
  const requestedCurrency = initialCurrency ?? params.get("currency");
  const [selection, setSelection] = useState(requestedCurrency);
  const packCurrency = getPackDefaultCurrency(company.businessProfile?.countryCode);
  const defaultCurrency =
    company.reportingCurrency && currencies.includes(company.reportingCurrency)
      ? company.reportingCurrency
      : currencies.includes(packCurrency)
        ? packCurrency
        : currencies[0];
  const currency = currencies.find((item) => item === selection) ?? defaultCurrency;
  const wallets = report.wallets.filter((wallet) => wallet.currency === currency);
  const accountNameCounts = new Map<string, number>();
  for (const item of wallets) {
    accountNameCounts.set(item.account, (accountNameCounts.get(item.account) ?? 0) + 1);
  }
  const seenAccountNames = new Map<string, number>();
  const walletOptions = wallets.map((item) => {
    const count = accountNameCounts.get(item.account) ?? 1;
    const index = (seenAccountNames.get(item.account) ?? 0) + 1;
    seenAccountNames.set(item.account, index);
    return {
      item,
      value: item.walletId ?? (count > 1 ? `${item.account}\0${index}` : item.account),
      label:
        count > 1
          ? `${item.account} (${index}) · ${item.currency}`
          : `${item.account} · ${item.currency}`,
    };
  });
  const [account, setAccount] = useState(params.get("wallet"));
  // Resolve exact durable wallet IDs before falling back to legacy display-name URL parameters.
  const matchedWalletOption = account
    ? (walletOptions.find((option) => option.value === account) ??
      walletOptions.find((option) => option.item.account === account))
    : undefined;
  const selectedWalletOption = matchedWalletOption ?? walletOptions[0];
  const wallet = selectedWalletOption?.item;
  const matchedWalletValue = matchedWalletOption?.value ?? null;
  const performance = report.performance.find((row) => row.currency === currency);

  function navigate(values: Record<string, string | null>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(values)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    if (currency && !Object.hasOwn(values, "currency")) next.set("currency", currency);
    startTransition(() => router.push(`${pathname}?${next}`, { scroll: false }));
  }
  function selectPeriod(range: ReportPeriod) {
    startTransition(() => {
      setPeriod(range);
      navigate({ from: range.from, to: range.to, month: null });
    });
  }
  function detailHref(route: string, extra: Record<string, string> = {}) {
    const query = new URLSearchParams({ from: report.period.from, to: report.period.to, ...extra });
    if (currency) query.set("currency", currency);
    if (matchedWalletValue) {
      query.set("wallet", matchedWalletValue);
    }
    return path(`/reports/${route}?${query}${extra.category ? "#expenses" : ""}`);
  }
  const profitAndLoss = detailHref("profit-and-loss");
  return (
    <CompanyPage>
      <ReportHeader period={report.period} currency={currency} wallet={matchedWalletValue} />
      <div className="mb-6 flex flex-wrap items-center gap-3">
        {currency ? (
          <NativeSelect
            aria-label={t("reports.currency")}
            value={currency}
            onChange={(event) => {
              setSelection(event.target.value);
              setAccount(null);
              navigate({ currency: event.target.value, wallet: null });
            }}
          >
            {currencies.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </NativeSelect>
        ) : null}
        <DateRangePicker
          value={period}
          today={today}
          financialYearEnd={company.financialYearEnd}
          onChange={selectPeriod}
        />
      </div>
      <div className="grid gap-6" aria-busy={pending}>
        <ReportReviewWarning count={report.pendingReviewCount} period={report.period} />
        <Card
          as="div"
          className="grid divide-y divide-border sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)] sm:divide-x sm:divide-y-0"
        >
          {(
            [
              ["profit", "reports.profitLoss"],
              ["income", "reports.income"],
              ["expenses", "reports.expenses"],
            ] as const
          ).map(([field, label]) => (
            <section key={field} className="min-w-0 p-6">
              <CardTitle className="mb-2 text-muted-foreground">{t(label)}</CardTitle>
              <div className="min-w-0 overflow-x-auto">
                {performance ? (
                  <Link
                    href={profitAndLoss}
                    className={
                      field === "profit"
                        ? "text-display font-medium hover:underline xl:text-hero"
                        : "text-section font-medium hover:underline"
                    }
                  >
                    <MoneyAmount value={deserializeMoney(performance[field])} />
                  </Link>
                ) : (
                  <span className="text-body text-muted-foreground">
                    {t("reports.noActivityInPeriod")}
                  </span>
                )}
              </div>
            </section>
          ))}
        </Card>
        <div className="grid items-start gap-6 xl:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>{t("reports.overviewMonthly")}</CardTitle>
            </CardHeader>
            <CardBody>
              <MonthlyPerformance
                rows={report.monthly
                  .filter((row) => row.currency === currency)
                  .sort((a, b) => a.month.localeCompare(b.month))}
              />
            </CardBody>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("reports.overviewSpending")}</CardTitle>
            </CardHeader>
            <CardBody>
              <CategorySpending
                rows={report.spending.filter((row) => row.amount.currency === currency)}
                href={(category) => detailHref("profit-and-loss", { category })}
              />
            </CardBody>
          </Card>
        </div>
        <Card>
          <CardHeader>
            <CardTitle>{t("reports.overviewWalletBalance")}</CardTitle>
            {selectedWalletOption ? (
              <NativeSelect
                aria-label={t("reports.wallet")}
                value={selectedWalletOption.value}
                onChange={(event) => {
                  setAccount(event.target.value);
                  navigate({ wallet: event.target.value });
                }}
              >
                {walletOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </NativeSelect>
            ) : null}
          </CardHeader>
          <CardBody>
            <WalletBalances wallet={wallet} />
          </CardBody>
        </Card>
        {capabilities.vat.report.status === "historical" ||
        capabilities.directorLoans.report.status === "historical" ? (
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle>{t("reports.historicalReportsTitle")}</CardTitle>
                <Badge tone="neutral">{t("reports.historicalReportBadge")}</Badge>
              </div>
            </CardHeader>
            <CardBody className="grid gap-3">
              <p className="text-caption text-muted-foreground">
                {t("reports.historicalReportsHelp")}
              </p>
              <div className="flex flex-wrap gap-2">
                {capabilities.vat.report.status === "historical" ? (
                  <ButtonLink href={detailHref("vat-return")} size="sm" variant="secondary">
                    {t("reports.vatReturn")}
                  </ButtonLink>
                ) : null}
                {capabilities.directorLoans.report.status === "historical" ? (
                  <ButtonLink
                    href={detailHref("director-loans", { asOf: report.period.to })}
                    size="sm"
                    variant="secondary"
                  >
                    {t("reports.directorLoans")}
                  </ButtonLink>
                ) : null}
              </div>
            </CardBody>
          </Card>
        ) : null}
      </div>
    </CompanyPage>
  );
}
