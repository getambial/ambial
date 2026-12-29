import {
  addMoney,
  createMoney,
  deserializeMoney,
  moneyDecimal,
  type Currency,
  type SerializedMoney,
} from "@ambial/core/money";
import type { CompanyReport } from "../../lib/reports";

export function csvEscape(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an RFC 4180 CSV with UTF-8 BOM and CRLF line endings for Excel/accountant software.
 * Numeric decimal columns are written raw (no formula prefix) so spreadsheets parse them as numbers.
 */
export function buildCsv(headers: string[], rows: (string | { decimal: string })[][]): string {
  const formatCell = (cell: string | { decimal: string }) =>
    typeof cell === "string" ? csvEscape(cell) : cell.decimal;
  const lines = [
    headers.map(csvEscape).join(","),
    ...rows.map((row) => row.map(formatCell).join(",")),
  ];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export function decimal(money: SerializedMoney): { decimal: string } {
  return { decimal: moneyDecimal(deserializeMoney(money)) };
}

export function slugifyFileName(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "company";
}

export function safeReceiptEntryName(date: string | null, id: string, fileName: string): string {
  const base = fileName
    .replace(/^.*[\\/]/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+/, "")
    .slice(0, 80);
  const cleanName = base || "receipt";
  const prefix = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}-` : "";
  return `${prefix}${id.slice(0, 8)}-${cleanName}`;
}

type Sheet = CompanyReport["balanceSheet"];

const accountLabels: Record<Sheet["lines"][number]["account"], string> = {
  cash: "Cash at bank",
  receivables: "Unpaid invoices",
  "director-receivable": "Amounts owed by directors",
  "tax-receivable": "VAT reclaimable",
  "director-payable": "Amounts owed to directors",
  "tax-payable": "VAT payable",
  "customer-credits": "Customer credits owed",
  "owner-capital": "Owner’s capital introduced",
  "owner-drawings": "Owner’s drawings",
  earnings: "Retained profit / loss",
  overdraft: "Bank overdraft",
};

const groups: { label: string; total: string; accounts: Sheet["lines"][number]["account"][] }[] = [
  {
    label: "Assets",
    total: "Total assets",
    accounts: ["cash", "receivables", "director-receivable", "tax-receivable"],
  },
  {
    label: "Liabilities",
    total: "Total liabilities",
    accounts: ["director-payable", "tax-payable", "customer-credits", "overdraft"],
  },
  {
    label: "Equity",
    total: "Total equity",
    accounts: ["owner-capital", "owner-drawings", "earnings"],
  },
];

function sumLines(currency: Currency, lines: Sheet["lines"]): { decimal: string } {
  const total = addMoney(
    createMoney(0n, currency),
    ...lines.map((line) => deserializeMoney(line.amount)),
  );
  return { decimal: moneyDecimal(total) };
}

export function formatBalanceSheetCsv(sheet: Sheet, asOf: string): string | null {
  const currency = sheet.currencies[0];
  if (
    sheet.issues.length > 0 ||
    sheet.currencies.length !== 1 ||
    sheet.lines.length === 0 ||
    !currency ||
    !sheet.lines.every((line) => line.amount.currency === currency)
  ) {
    return null;
  }
  const rows: (string | { decimal: string })[][] = [];
  for (const group of groups) {
    const lines = sheet.lines.filter((line) => group.accounts.includes(line.account));
    for (const line of lines) {
      rows.push([asOf, currency, group.label, accountLabels[line.account], decimal(line.amount)]);
    }
    rows.push([asOf, currency, group.label, group.total, sumLines(currency, lines)]);
  }
  const liabilitiesAndEquityAccounts = [
    ...(groups[1]?.accounts ?? []),
    ...(groups[2]?.accounts ?? []),
  ];
  const liabilitiesAndEquity = sheet.lines.filter((line) =>
    liabilitiesAndEquityAccounts.includes(line.account),
  );
  rows.push([
    asOf,
    currency,
    "Check",
    "Total liabilities and equity",
    sumLines(currency, liabilitiesAndEquity),
  ]);
  return buildCsv(["As at", "Currency", "Section", "Account", "Balance"], rows);
}
