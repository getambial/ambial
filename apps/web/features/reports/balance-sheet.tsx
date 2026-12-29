"use client";

import { deserializeMoney, type SerializedMoney } from "@ambial/core/money";
import { ChevronDown, Download, Printer } from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button } from "@/components/ui";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useCompany } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { CompanyReport } from "@/lib/reports";

import {
  accountLabels,
  balanceSheetCsv,
  balanceSheetGroups,
  canExportBalanceSheet,
  totalBalanceSheetLines,
} from "./balance-sheet-export";

import { CashValuation } from "./cash-valuation";

type Sheet = CompanyReport["balanceSheet"];
type Line = Sheet["lines"][number];

const issueLabels = {
  "multiple-currencies": "reports.balanceSheetMultipleCurrencies",
  "opening-balance": "reports.balanceSheetOpeningBalance",
  unreviewed: "reports.balanceSheetUnreviewed",
  unsupported: "reports.balanceSheetUnsupported",
  "statement-gap": "reports.balanceSheetStatementGap",
} as const;

function Amount({ value }: { value: SerializedMoney }) {
  return <MoneyAmount value={deserializeMoney(value)} />;
}

function AccountRows({ line }: { line: Line }) {
  const { path } = useCompany();
  const [open, setOpen] = useState(false);
  const id = useId();
  const label = t(accountLabels[line.account]);
  return (
    <>
      <TableRow
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("button,a")) return;
          setOpen((current) => !current);
        }}
        className="cursor-pointer transition-colors hover:bg-subtle/60"
      >
        <TableCell>{label}</TableCell>
        <TableCell align="end">
          <Button
            variant="ghost"
            size="xs"
            className="text-foreground"
            aria-label={t("reports.balanceSheetEntries", { account: label })}
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            onClick={() => setOpen(!open)}
            trailingIcon={
              <ChevronDown
                className={open ? "rotate-180 transition-transform" : "transition-transform"}
              />
            }
          >
            <Amount value={line.amount} />
          </Button>
        </TableCell>
      </TableRow>
      {open ? (
        <TableRow id={id} className="bg-subtle/50">
          <TableCell colSpan={2} className="px-5 py-3">
            <div className="rounded-md border border-border bg-card">
              <Table aria-label={t("reports.balanceSheetEntries", { account: label })}>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("reports.source")}</TableHead>
                    <TableHead>{t("reports.date")}</TableHead>
                    <TableHead align="end">{t("reports.signedAmount")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {line.entries.map(({ source, amount }) => (
                    <TableRow key={`${source.kind}-${source.id}`}>
                      <TableCell>
                        <Link
                          href={path(
                            source.kind === "opening-balance"
                              ? "/settings#opening-balances"
                              : source.kind === "invoice"
                                ? `/invoices?invoice=${encodeURIComponent(source.id)}`
                                : `/transactions?${source.kind === "personal-expense" ? "personalExpense" : "item"}=${encodeURIComponent(source.id)}`,
                          )}
                          className="font-medium hover:underline focus-visible:underline"
                        >
                          {source.label}
                        </Link>
                      </TableCell>
                      <TableCell>{formatDate(source.date)}</TableCell>
                      <TableCell align="end">
                        {BigInt(amount.minorUnits) > 0n ? "+" : null}
                        <Amount value={amount} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </TableCell>
        </TableRow>
      ) : null}
    </>
  );
}

export function BalanceSheet({ balanceSheet }: { balanceSheet: Sheet }) {
  const valuation = balanceSheet.cashValuation;
  const showCash =
    valuation &&
    valuation.wallets.length > 0 &&
    (balanceSheet.issues.length > 0 ||
      balanceSheet.currencies.length > 1 ||
      valuation.wallets.some((wallet) => wallet.amount?.currency !== valuation.currency));
  return (
    <div className="grid gap-8">
      {showCash ? <CashValuation valuation={valuation} /> : null}
      <RecordedBalanceSheet balanceSheet={balanceSheet} />
    </div>
  );
}

function RecordedBalanceSheet({ balanceSheet }: { balanceSheet: Sheet }) {
  const { path } = useCompany();
  const { currencies, issues, lines } = balanceSheet;
  const reasons =
    currencies.length > 1 && !issues.includes("multiple-currencies")
      ? [...issues, "multiple-currencies" as const]
      : issues;
  if (reasons.length) {
    return (
      <div className="grid gap-2 border-y border-border py-4 text-caption text-muted-foreground">
        <p>{t("reports.balanceSheetUnavailable")}</p>
        {currencies.length > 0 ? (
          <p>{t("reports.balanceSheetCurrencies", { currencies: currencies.join(", ") })}</p>
        ) : null}
        <ul className="list-disc space-y-1 pl-5">
          {reasons.map((issue) => (
            <li key={issue}>{t(issueLabels[issue])}</li>
          ))}
        </ul>
        {reasons.includes("opening-balance") && (
          <p className="pt-1">
            <Link
              href={path("/settings#opening-balances")}
              className="font-medium text-foreground underline underline-offset-4"
            >
              {t("reports.setOpeningBalances")}
            </Link>
          </p>
        )}
      </div>
    );
  }
  const currency = currencies[0];
  if (!currency || !lines.length) {
    return (
      <p className="border-y border-border py-4 text-caption text-muted-foreground">
        {t("reports.balanceSheetEmpty")}
      </p>
    );
  }
  return (
    <Table aria-label={t("reports.balanceSheet")} containerClassName="print:overflow-visible">
      <TableHeader>
        <TableRow>
          <TableHead>{t("reports.item")}</TableHead>
          <TableHead align="end">{t("reports.balanceSheetAmount")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {balanceSheetGroups.map((group) => {
          const rows = lines.filter((line) =>
            group.accounts.some((account) => account === line.account),
          );
          return (
            <GroupRows
              key={group.label}
              label={t(group.label)}
              totalLabel={t(group.total)}
              lines={rows}
              total={totalBalanceSheetLines(currency, rows)}
            />
          );
        })}
        <TableRow>
          <TableCell className="font-medium">{t("reports.totalLiabilitiesAndEquity")}</TableCell>
          <TableCell align="end" className="font-medium">
            <Amount
              value={totalBalanceSheetLines(
                currency,
                lines.filter(
                  (line) =>
                    line.account === "director-payable" ||
                    line.account === "overdraft" ||
                    line.account === "earnings",
                ),
              )}
            />
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );
}

function GroupRows({
  label,
  totalLabel,
  lines,
  total,
}: {
  label: string;
  totalLabel: string;
  lines: Line[];
  total: SerializedMoney;
}) {
  return (
    <>
      <TableRow>
        <TableCell colSpan={2} className="font-medium">
          {label}
        </TableCell>
      </TableRow>
      {lines.map((line) => (
        <AccountRows key={line.account} line={line} />
      ))}
      <TableRow>
        <TableCell className="font-medium">{totalLabel}</TableCell>
        <TableCell align="end" className="font-medium">
          <Amount value={total} />
        </TableCell>
      </TableRow>
    </>
  );
}

export function BalanceSheetActions({ balanceSheet, asOf }: { balanceSheet: Sheet; asOf: string }) {
  function download() {
    const csv = balanceSheetCsv(balanceSheet, asOf);
    if (csv === null) return;
    const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `balance-sheet-${asOf}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  return (
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      {canExportBalanceSheet(balanceSheet) ? (
        <Button variant="secondary" leadingIcon={<Download />} onClick={download}>
          {t("reportExport.exportCsv")}
        </Button>
      ) : null}
      <Button variant="secondary" leadingIcon={<Printer />} onClick={() => window.print()}>
        {t("reportExport.printBalanceSheet")}
      </Button>
    </div>
  );
}
