import {
  addMoney,
  createMoney,
  deserializeMoney,
  moneyDecimal,
  serializeMoney,
  type Currency,
} from "@ambial/core/money";
import { t } from "@/i18n";
import { formatDate } from "@/lib/format";
import type { CompanyReport } from "@/lib/reports";

type Sheet = CompanyReport["balanceSheet"];

export const accountLabels = {
  cash: "reports.cash",
  receivables: "reports.receivables",
  "director-receivable": "reports.directorReceivable",
  "director-payable": "reports.directorPayable",
  earnings: "reports.earnings",
  overdraft: "reports.overdraft",
} as const;

export const balanceSheetGroups = [
  {
    label: "reports.assets",
    total: "reports.totalAssets",
    accounts: ["cash", "receivables", "director-receivable"],
  },
  {
    label: "reports.liabilities",
    total: "reports.totalLiabilities",
    accounts: ["director-payable", "overdraft"],
  },
  { label: "reports.equity", total: "reports.totalEquity", accounts: ["earnings"] },
] as const;

export function totalBalanceSheetLines(currency: Currency, lines: Sheet["lines"]) {
  return serializeMoney(
    addMoney(createMoney(0n, currency), ...lines.map((line) => deserializeMoney(line.amount))),
  );
}

export function canExportBalanceSheet(sheet: Sheet): boolean {
  return (
    sheet.issues.length === 0 &&
    sheet.currencies.length === 1 &&
    sheet.lines.length > 0 &&
    sheet.lines.every((line) => line.amount.currency === sheet.currencies[0])
  );
}

export function balanceSheetCsv(sheet: Sheet, asOf: string): string | null {
  const currency = sheet.currencies[0];
  if (!canExportBalanceSheet(sheet) || !currency) return null;
  const amount = (value: Sheet["lines"][number]["amount"]) => moneyDecimal(deserializeMoney(value));
  const rows: string[][] = [
    [t("reports.balanceSheet"), ""],
    [t("reportExport.asAt"), formatDate(asOf)],
    [t("reports.currency"), currency],
    [t("reports.item"), t("reports.balanceSheetAmount")],
  ];
  for (const group of balanceSheetGroups) {
    const lines = sheet.lines.filter((line) =>
      group.accounts.some((account) => account === line.account),
    );
    rows.push([t(group.label), ""]);
    for (const line of lines) rows.push([t(accountLabels[line.account]), amount(line.amount)]);
    rows.push([t(group.total), amount(totalBalanceSheetLines(currency, lines))]);
  }
  const liabilitiesAndEquity = sheet.lines.filter(
    (line) =>
      line.account === "director-payable" ||
      line.account === "overdraft" ||
      line.account === "earnings",
  );
  rows.push([
    t("reports.totalLiabilitiesAndEquity"),
    amount(totalBalanceSheetLines(currency, liabilitiesAndEquity)),
  ]);
  return (
    rows.map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",")).join("\r\n") +
    "\r\n"
  );
}
