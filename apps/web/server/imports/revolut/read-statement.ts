import { t } from "@/i18n/server";
import { parseMoney } from "@ambial/core/money";
import { isVerifiedConnectorCurrency } from "@/lib/currencies";
import { CsvError, parse } from "csv-parse/sync";

import type { StatementRow } from "../statement-row";

const requiredHeaders = [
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
type Header = (typeof requiredHeaders)[number];
const supportedTypes = new Set([
  "CARD_PAYMENT",
  "CARD_REFUND",
  "REFUND",
  "TOPUP",
  "TRANSFER",
  "EXCHANGE",
  "FEE",
]);

function readRow(row: Record<Header, string>, rowNumber: number): StatementRow {
  function invalid(field: Header): never {
    throw new Error(t("server.revolutFieldInvalid", { rowNumber, field }));
  }

  function required(field: Header) {
    return row[field].trim() || invalid(field);
  }

  function money(field: Header, currencyField: Header) {
    const currency = row[currencyField].trim();
    if (!isVerifiedConnectorCurrency(currency)) invalid(currencyField);
    try {
      return parseMoney(row[field].trim(), currency);
    } catch {
      return invalid(field);
    }
  }

  if (row.State !== "COMPLETED") invalid("State");
  if (!supportedTypes.has(row.Type)) invalid("Type");
  const completedDate = required("Date completed (UTC)");
  const date = new Date(`${completedDate}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(completedDate) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== completedDate
  ) {
    invalid("Date completed (UTC)");
  }
  const exchangeRate = row["Exchange rate"].trim() || null;
  if (exchangeRate && (!/^\d+(?:\.\d+)?$/.test(exchangeRate) || !/[1-9]/.test(exchangeRate)))
    invalid("Exchange rate");

  return {
    rowNumber,
    account: required("Account"),
    transactionId: required("ID"),
    type: row.Type,
    completedDate,
    description: row.Description,
    reference: row.Reference,
    amount: money("Total amount", "Payment currency"),
    paymentAmount: money("Amount", "Payment currency"),
    originalAmount: money("Orig amount", "Orig currency"),
    fee: money("Fee", "Fee currency"),
    balance: money("Balance", "Payment currency"),
    exchangeRate,
  };
}

function reconcileBalances(rows: StatementRow[]) {
  const previousByWallet = new Map<string, StatementRow>();
  const seen = new Set<string>();
  for (const row of rows.toReversed()) {
    const wallet = JSON.stringify([row.account, row.amount.currency]);
    const transaction = JSON.stringify([row.account, row.amount.currency, row.transactionId]);
    if (seen.has(transaction)) continue;
    seen.add(transaction);
    const previous = previousByWallet.get(wallet);
    if (previous && previous.balance.minorUnits + row.amount.minorUnits !== row.balance.minorUnits)
      throw new Error(
        t("server.revolutBalanceMismatch", {
          rowNumber: row.rowNumber,
          previousRowNumber: previous.rowNumber,
          balanceField: "Balance",
          amountField: "Total amount",
          account: row.account,
          currency: row.amount.currency,
        }),
      );
    previousByWallet.set(wallet, row);
  }
}

export function readRevolutStatement(input: string): StatementRow[] {
  let sawHeader = false;
  let records: Record<Header, string>[];
  try {
    records = parse(input, {
      bom: true,
      skip_empty_lines: true,
      columns(headers: string[]) {
        sawHeader = true;
        for (const name of requiredHeaders) {
          if (!headers.includes(name)) throw new Error(t("server.revolutColumnMissing", { name }));
          if (headers.indexOf(name) !== headers.lastIndexOf(name))
            throw new Error(t("server.revolutColumnDuplicate", { name }));
        }
        // Exclude unused columns, including card details and counterparty identifiers.
        return headers.map((header) =>
          requiredHeaders.some((name) => name === header) ? header : false,
        );
      },
    });
  } catch (error) {
    if (error instanceof CsvError) {
      const line = typeof error.lines === "number" ? error.lines : String(error.lines ?? "");
      throw new Error(t("server.revolutCsvMalformed", { line }));
    }
    throw error;
  }
  if (!sawHeader) throw new Error(t("server.revolutHeaderMissing"));
  const rows = records.map((row, index) => readRow(row, index + 2));
  reconcileBalances(rows);
  return rows;
}
