import { createHash } from "node:crypto";
import { createMoney, type Currency, isCurrency, type Money, parseMoney } from "@ambial/core/money";
import { isVerifiedConnectorCurrency } from "@/lib/currencies";
import { CsvError, parse } from "csv-parse/sync";
import { t } from "@/i18n/server";
import type {
  CsvColumnMapping,
  CsvDateFormat,
  CsvHeaderInspection,
} from "../../../lib/statement-import";
import type { StatementRow } from "../statement-row";

const revolutHeaders = [
  "Date completed (UTC)",
  "ID",
  "Type",
  "State",
  "Description",
  "Reference",
  "Account",
  "Payment currency",
  "Total amount",
  "Amount",
  "Orig currency",
  "Orig amount",
  "Fee",
  "Fee currency",
  "Balance",
  "Exchange rate",
] as const;

const monthNames: Record<string, string> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

function parseRawRows(input: string): string[][] {
  try {
    return parse(input, {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
    }) as string[][];
  } catch (error) {
    if (error instanceof CsvError) {
      const line = typeof error.lines === "number" ? error.lines : String(error.lines ?? "");
      throw new Error(t("server.genericCsvMalformed", { line }));
    }
    throw error;
  }
}

function matchHeader(headers: string[], patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const found = headers.find((header) => pattern.test(header.trim()));
    if (found) return found;
  }
  return undefined;
}

// Non-currency 3-letter qualifiers commonly found in parentheses in bank CSV headers.
const NON_CURRENCY_PARENTHESIZED = new Set([
  "UTC",
  "GMT",
  "BST",
  "CET",
  "EST",
  "EDT",
  "PST",
  "PDT",
  "NET",
  "VAT",
  "TAX",
  "INC",
  "EXC",
  "POS",
  "NEG",
  "REF",
  "NUM",
  "QTY",
  "AVG",
  "MIN",
  "MAX",
  "FEE",
  "SUM",
  "AMT",
  "BAL",
  "DAY",
  "MON",
  "TUE",
  "WED",
  "THU",
  "FRI",
  "SAT",
  "SUN",
]);

// Common lowercase English words that collide with ISO 4217 codes (still matched when UPPERCASE or parenthesised).
const LOWERCASE_ENGLISH_COLLISIONS = new Set([
  "ALL",
  "BOB",
  "CUP",
  "GEL",
  "MAD",
  "MOP",
  "PEN",
  "TOP",
  "TRY",
]);

// Supplemental ISO 4217 fund/metal/special/recent codes omitted by some Intl runtime tables.
const EXTRA_ISO_4217_CODES = [
  "BOV",
  "CHE",
  "CHW",
  "CLF",
  "COU",
  "MXV",
  "SLE",
  "USN",
  "UYI",
  "UYW",
  "VED",
  "XAG",
  "XAU",
  "XBA",
  "XBB",
  "XBC",
  "XBD",
  "XDR",
  "XPD",
  "XPT",
  "XSU",
  "XTS",
  "XUA",
  "XXX",
  "ZWG",
];

const ISO_CURRENCY_CODES: ReadonlySet<string> = (() => {
  const codes = new Set<string>(EXTRA_ISO_4217_CODES);
  if (typeof Intl !== "undefined" && typeof Intl.supportedValuesOf === "function") {
    try {
      for (const code of Intl.supportedValuesOf("currency")) {
        codes.add(code.toUpperCase());
      }
    } catch {
      // Fallback to supplemental + kernel codes
    }
  }
  return codes;
})();

function isIsoCurrencyCode(code: string): boolean {
  return isCurrency(code) || ISO_CURRENCY_CODES.has(code);
}

function headerCurrencyCodes(header: string): string[] {
  const found: string[] = [];
  // 1. Explicit parenthesised 3-letter codes, e.g. "Amount (CLF)", "Amount (XAU)", "Amount ( USD )".
  for (const match of header.matchAll(/\(\s*([A-Za-z]{3})\s*\)/g)) {
    const code = (match[1] ?? "").toUpperCase();
    if (code && !NON_CURRENCY_PARENTHESIZED.has(code) && !found.includes(code)) {
      found.push(code);
    }
  }
  // 2. Standalone 3-letter ISO currency tokens anywhere in the header (including inside multi-word
  //    parenthesised qualifiers such as "Amount (USD net)" or "Amount (in JPY)").
  for (const match of header.matchAll(/\b([A-Za-z]{3})\b/g)) {
    const raw = match[1] ?? "";
    const upper = raw.toUpperCase();
    if (!isIsoCurrencyCode(upper)) continue;
    if (LOWERCASE_ENGLISH_COLLISIONS.has(upper) && raw !== upper) continue;
    if (!found.includes(upper)) found.push(upper);
  }
  return found;
}

function currencyColumnIndices(headers: string[]): number[] {
  const indices: number[] = [];
  for (let i = 0; i < headers.length; i += 1) {
    if (/^currency$/i.test((headers[i] ?? "").trim())) indices.push(i);
  }
  return indices;
}

function detectCurrency(headers: string[], sampleRows: string[][]): Currency | undefined {
  const currencyCols = currencyColumnIndices(headers);
  if (currencyCols.length > 0) {
    const found = new Set<string>();
    for (const row of sampleRows) {
      for (const idx of currencyCols) {
        const value = row[idx]?.trim().toUpperCase();
        if (value) found.add(value);
      }
    }
    if (found.size === 1) {
      const only = [...found][0];
      return only && isVerifiedConnectorCurrency(only) ? only : undefined;
    }
    if (found.size > 1) return undefined;
  }
  const headerCurrencies = new Set<string>();
  for (const header of headers) {
    for (const code of headerCurrencyCodes(header)) {
      headerCurrencies.add(code);
    }
  }
  if (headerCurrencies.size === 1) {
    const only = [...headerCurrencies][0];
    return only && isVerifiedConnectorCurrency(only) ? only : undefined;
  }
  if (headerCurrencies.size > 1) return undefined;
  return "GBP";
}

export function inspectBankCsv(input: string): CsvHeaderInspection {
  const rows = parseRawRows(input);
  const headerRow = rows[0];
  if (!headerRow || headerRow.length < 2) {
    throw new Error(t("server.genericCsvHeaderMissing"));
  }
  const headers = headerRow.map((h) => h.trim());
  const nonEmptyHeaders = headers.filter((h) => h.length > 0);
  if (nonEmptyHeaders.length < 2) {
    throw new Error(t("server.genericCsvHeaderMissing"));
  }
  const isRevolut = revolutHeaders.every((name) => headers.includes(name));
  const sampleRows = rows.slice(1, 5);

  const dateColumn = matchHeader(headers, [
    /^date completed/i,
    /^transaction date$/i,
    /^completed date$/i,
    /^date$/i,
    /date/i,
  ]);
  const descriptionColumn = matchHeader(headers, [
    /^counter ?party$/i,
    /^transaction description$/i,
    /^description$/i,
    /^merchant$/i,
    /^name$/i,
    /^memo$/i,
    /^details$/i,
    /^payee$/i,
    /description|payee|merchant|narrative/i,
  ]);
  const referenceColumn = matchHeader(headers, [/^payment reference$/i, /^reference$/i, /ref/i]);
  const debitColumn = matchHeader(headers, [
    /^money out/i,
    /^paid out/i,
    /^debit/i,
    /^outflow/i,
    /^withdrawal/i,
  ]);
  const creditColumn = matchHeader(headers, [
    /^money in/i,
    /^paid in/i,
    /^credit/i,
    /^inflow/i,
    /^deposit/i,
  ]);
  const amountColumn = matchHeader(headers, [
    /^amount\s*\([A-Z]{3}\)$/i,
    /^total amount$/i,
    /^amount$/i,
    /^value$/i,
    /amount/i,
  ]);
  const balanceColumn = matchHeader(headers, [
    /^balance\s*\([A-Z]{3}\)$/i,
    /^running balance$/i,
    /^balance$/i,
    /balance/i,
  ]);

  const useSplit = Boolean(debitColumn && creditColumn && !amountColumn);
  const detectedCurrency = detectCurrency(headers, sampleRows);
  const suggested: Partial<CsvColumnMapping> = {
    ...(detectedCurrency ? { currency: detectedCurrency } : {}),
    dateFormat: "auto",
    ...(dateColumn ? { dateColumn } : {}),
    ...(descriptionColumn ? { descriptionColumn } : {}),
    ...(referenceColumn && referenceColumn !== descriptionColumn ? { referenceColumn } : {}),
    amountMode: useSplit ? "split" : "signed",
    ...(useSplit
      ? { debitColumn, creditColumn }
      : amountColumn
        ? { amountColumn }
        : debitColumn && creditColumn
          ? { amountMode: "split", debitColumn, creditColumn }
          : {}),
    ...(balanceColumn ? { balanceColumn } : {}),
  };

  return { isRevolut, headers, sampleRows, suggested };
}

function validCalendarDate(year: number, month: number, day: number): string | null {
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

function resolveSlashFormat(rawValues: string[], format: CsvDateFormat): "uk" | "us" {
  if (format === "uk" || format === "us") return format;
  let sawUkOnly = false;
  let sawUsOnly = false;
  for (const raw of rawValues) {
    const match = raw.trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T].*)?$/);
    if (!match) continue;
    const first = Number(match[1]);
    const second = Number(match[2]);
    if (first > 12) sawUkOnly = true;
    if (second > 12) sawUsOnly = true;
  }
  if (sawUsOnly && !sawUkOnly) return "us";
  return "uk";
}

function parseDateValue(
  raw: string,
  format: CsvDateFormat,
  resolvedSlash: "uk" | "us",
): string | null {
  const value = raw.trim();
  if (!value) return null;

  // Unambiguous ISO dates (YYYY-MM-DD / YYYY/MM/DD) are always accepted regardless of dateFormat.
  const isoMatch = value.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T].*)?$/);
  if (isoMatch) {
    return validCalendarDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }
  if (format === "iso") return null;

  // Named month: e.g. "14 Apr 2026" or "14-Apr-2026"
  const namedMatch = value.match(/^(\d{1,2})[\s-]+([A-Za-z]{3})[a-z]*[\s-]+(\d{4})$/);
  if (namedMatch?.[2]) {
    const month = monthNames[namedMatch[2].toLowerCase()];
    if (!month) return null;
    return validCalendarDate(Number(namedMatch[3]), Number(month), Number(namedMatch[1]));
  }

  // DD/MM/YYYY or MM/DD/YYYY (with / or -)
  const slashMatch = value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T].*)?$/);
  if (slashMatch) {
    const first = Number(slashMatch[1]);
    const second = Number(slashMatch[2]);
    const year = Number(slashMatch[3]);
    return resolvedSlash === "uk"
      ? validCalendarDate(year, second, first)
      : validCalendarDate(year, first, second);
  }

  return null;
}

/**
 * Strips currency symbols, spaces, thousands separators, and accounting parentheses
 * before delegating to `@ambial/core/money`'s exact integer `parseMoney`.
 */
function cleanMoneyString(raw: string): string {
  let value = raw.trim();
  if (!value) return "";
  let negative = false;
  if (value.startsWith("(") && value.endsWith(")")) {
    negative = true;
    value = value.slice(1, -1).trim();
  }
  value = value.replace(/[£€$\s]/g, "");
  if (value.startsWith("+")) value = value.slice(1);
  if (value.startsWith("-")) {
    negative = !negative;
    value = value.slice(1);
  }
  // Remove standard English thousands commas (e.g. "1,234.56")
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(value)) {
    value = value.replaceAll(",", "");
  }
  return negative ? `-${value}` : value;
}

function parseExactMoney(raw: string, currency: Currency): Money | null {
  const cleaned = cleanMoneyString(raw);
  if (!cleaned) return null;
  try {
    return parseMoney(cleaned, currency);
  } catch {
    return null;
  }
}

function checkDirection(rows: StatementRow[], chronological: boolean): boolean {
  const ordered = chronological ? rows : rows.toReversed();
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const curr = ordered[i];
    if (!prev || !curr) continue;
    if (prev.balance.minorUnits + curr.amount.minorUnits !== curr.balance.minorUnits) {
      return false;
    }
  }
  return true;
}

export function readGenericBankCsv(input: string, mapping: CsvColumnMapping): StatementRow[] {
  const accountName = mapping.accountName?.trim();
  if (!accountName || accountName.length > 80) {
    throw new Error(t("server.genericCsvAccountRequired"));
  }
  if (!isVerifiedConnectorCurrency(mapping.currency)) {
    throw new Error(t("server.genericCsvCurrencyRequired"));
  }

  const rawRows = parseRawRows(input);
  const headerRow = rawRows[0];
  if (!headerRow) throw new Error(t("server.genericCsvHeaderMissing"));
  const headers = headerRow.map((h) => h.trim());
  const dataRows = rawRows.slice(1);
  if (!dataRows.length) throw new Error(t("server.statementEmpty"));

  const colIndex = (name?: string): number => {
    if (!name) return -1;
    const idx = headers.indexOf(name);
    if (idx < 0) throw new Error(t("server.genericCsvColumnMissing", { name }));
    if (headers.indexOf(name) !== headers.lastIndexOf(name)) {
      throw new Error(t("server.revolutColumnDuplicate", { name }));
    }
    return idx;
  };

  const dateIdx = colIndex(mapping.dateColumn);
  const descIdx = colIndex(mapping.descriptionColumn);
  const refIdx = mapping.referenceColumn ? colIndex(mapping.referenceColumn) : -1;
  const balanceIdx = mapping.balanceColumn ? colIndex(mapping.balanceColumn) : -1;
  const currencyCols = currencyColumnIndices(headers);

  let amountIdx = -1;
  let debitIdx = -1;
  let creditIdx = -1;
  if (mapping.amountMode === "signed") {
    amountIdx = colIndex(mapping.amountColumn);
  } else {
    debitIdx = colIndex(mapping.debitColumn);
    creditIdx = colIndex(mapping.creditColumn);
  }

  // Reject explicit currency mismatches between mapped amount/balance headers and selected currency.
  for (const colName of [
    mapping.amountColumn,
    mapping.debitColumn,
    mapping.creditColumn,
    mapping.balanceColumn,
  ]) {
    if (!colName) continue;
    const headerCodes = headerCurrencyCodes(colName);
    if (headerCodes.some((code) => code !== mapping.currency)) {
      throw new Error(t("server.genericCsvCurrencyRequired"));
    }
  }

  const resolvedSlash = resolveSlashFormat(
    dataRows.map((row) => row[dateIdx] ?? ""),
    mapping.dateFormat,
  );

  const occurrenceCounts = new Map<string, number>();
  const zero = createMoney(0n, mapping.currency);
  const parsed: StatementRow[] = [];

  for (let i = 0; i < dataRows.length; i += 1) {
    const raw = dataRows[i];
    if (!raw) continue;
    const csvLine = i + 2;
    for (const idx of currencyCols) {
      const rowCurrency = (raw[idx] ?? "").trim().toUpperCase();
      if (rowCurrency && rowCurrency !== mapping.currency) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: headers[idx] ?? "Currency",
          }),
        );
      }
    }
    const completedDate = parseDateValue(raw[dateIdx] ?? "", mapping.dateFormat, resolvedSlash);
    if (!completedDate) {
      throw new Error(
        t("server.genericCsvFieldInvalid", { rowNumber: csvLine, field: mapping.dateColumn }),
      );
    }

    const description = (raw[descIdx] ?? "").trim();
    const reference = refIdx >= 0 ? (raw[refIdx] ?? "").trim() : "";
    if (!description && !reference) {
      throw new Error(
        t("server.genericCsvFieldInvalid", {
          rowNumber: csvLine,
          field: mapping.descriptionColumn,
        }),
      );
    }

    let amount: Money;
    if (mapping.amountMode === "signed") {
      const value = parseExactMoney(raw[amountIdx] ?? "", mapping.currency);
      if (!value) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.amountColumn ?? "Amount",
          }),
        );
      }
      amount = value;
    } else {
      const rawDebit = (raw[debitIdx] ?? "").trim();
      const rawCredit = (raw[creditIdx] ?? "").trim();
      const debit = rawDebit ? parseExactMoney(rawDebit, mapping.currency) : null;
      const credit = rawCredit ? parseExactMoney(rawCredit, mapping.currency) : null;
      if (rawDebit && !debit) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.debitColumn ?? "Debit",
          }),
        );
      }
      if (rawCredit && !credit) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.creditColumn ?? "Credit",
          }),
        );
      }
      const debitMinor = debit
        ? debit.minorUnits < 0n
          ? -debit.minorUnits
          : debit.minorUnits
        : 0n;
      const creditMinor = credit
        ? credit.minorUnits < 0n
          ? -credit.minorUnits
          : credit.minorUnits
        : 0n;
      if (debitMinor > 0n && creditMinor > 0n) {
        throw new Error(t("server.genericCsvSplitConflict", { rowNumber: csvLine }));
      }
      if (!rawDebit && !rawCredit) {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.debitColumn ?? "Amount",
          }),
        );
      }
      amount = createMoney(creditMinor - debitMinor, mapping.currency);
    }

    let balance: Money = zero;
    let balanceMissing = true;
    if (balanceIdx >= 0) {
      const rawBal = (raw[balanceIdx] ?? "").trim();
      if (rawBal) {
        const parsedBal = parseExactMoney(rawBal, mapping.currency);
        if (!parsedBal) {
          throw new Error(
            t("server.genericCsvFieldInvalid", {
              rowNumber: csvLine,
              field: mapping.balanceColumn ?? "Balance",
            }),
          );
        }
        balance = parsedBal;
        balanceMissing = false;
      } else {
        throw new Error(
          t("server.genericCsvFieldInvalid", {
            rowNumber: csvLine,
            field: mapping.balanceColumn ?? "Balance",
          }),
        );
      }
    }

    const baseKey = JSON.stringify([
      completedDate,
      description || reference,
      reference,
      amount.minorUnits.toString(),
      balanceMissing ? null : balance.minorUnits.toString(),
    ]);
    const occurrence = occurrenceCounts.get(baseKey) ?? 0;
    occurrenceCounts.set(baseKey, occurrence + 1);
    const transactionId = `csv_${createHash("sha256")
      .update(JSON.stringify([baseKey, occurrence]))
      .digest("hex")
      .slice(0, 24)}`;

    parsed.push({
      rowNumber: csvLine,
      account: accountName,
      transactionId,
      type: amount.minorUnits < 0n ? "DEBIT" : amount.minorUnits > 0n ? "CREDIT" : "ZERO",
      completedDate,
      description: description || reference,
      reference,
      amount,
      paymentAmount: amount,
      originalAmount: amount,
      fee: zero,
      balance,
      ...(balanceMissing ? { balanceMissing: true } : {}),
      exchangeRate: null,
    });
  }

  // Normalise ordering to newest-first (matching Revolut's rowNumber convention so all
  // wallet balance, bank statement, and balance sheet SQL queries work uniformly).
  const hasAllBalances = balanceIdx >= 0 && parsed.every((row) => !row.balanceMissing);
  let chronological: boolean;
  if (hasAllBalances && parsed.length > 1) {
    const validOldestFirst = checkDirection(parsed, true);
    const validNewestFirst = checkDirection(parsed, false);
    if (!validOldestFirst && !validNewestFirst) {
      throw new Error(
        t("server.genericCsvBalanceMismatch", {
          account: accountName,
          currency: mapping.currency,
        }),
      );
    }
    chronological = validOldestFirst && !validNewestFirst;
  } else {
    const first = parsed[0]?.completedDate ?? "";
    const last = parsed.at(-1)?.completedDate ?? "";
    chronological = first < last;
  }

  const newestFirst = chronological ? parsed.toReversed() : parsed;
  return newestFirst.map((row, idx) => ({ ...row, rowNumber: idx + 2 }));
}
