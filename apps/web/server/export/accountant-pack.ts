import "server-only";

import { type Currency, parseMoney, serializeMoney } from "@ambial/core/money";
import { strToU8, type Zippable, zip } from "fflate";
import type { Pool } from "pg";
import { t } from "@/i18n/server";
import { isFeatureAccessible } from "../../lib/company-capabilities";
import { isAppCurrency } from "../../lib/currencies";
import { isValidDateRange } from "../../lib/date-range";
import { formatFinancialYearEnd } from "../../lib/financial-year";
import type { ReportPeriod } from "../../lib/reports";
import type { ImportedStatementRow } from "../../lib/statement-import";
import { cashValuation } from "../balance-sheet/cash-valuation";
import { queryBalanceSheetSnapshot } from "../balance-sheet/store";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { readCompanyCapabilitiesInTx } from "../company-capabilities";
import { companyReadOnly } from "../company-transaction";
import { readLoanReport } from "../director-loans/report";
import { queryStatementReport, queryTransactions } from "../imports/statement-store";
import { type ReceiptBlobStore, readStoredReceiptBytes } from "../receipts/blob-store";
import { loadEcbRates } from "../reporting/fx";
import { reportingValuation } from "../reporting/sterling-valuation";
import { queryProfitAndLossSnapshot } from "../reporting/store";
import {
  buildCsv,
  decimal,
  formatBalanceSheetCsv,
  safeReceiptEntryName,
  slugifyFileName,
} from "./csv";

import { StoreError } from "@/server/store-error";

export class AccountantPackError extends StoreError<"not-found" | "validation"> {}

type CompanyMeta = {
  name: string;
  reporting_currency: string;
  financial_year_end_month: number;
  financial_year_end_day: number;
  country_code: string | null;
  business_type: string | null;
  registration_number: string | null;
};

type StoredReceiptRow = {
  id: string;
  file_name: string;
  content_type: string;
  file_hash: string;
  uploaded_at: Date;
  transaction_id: string | null;
  personal_expense_id: string | null;
  file_bytes: Buffer | null;
  storage_key: string | null;
};

function transactionClassification(row: ImportedStatementRow): {
  status: string;
  reference: string;
} {
  if (row.expenseCategoryName) {
    return {
      status: "Approved expense",
      reference: row.expenseDescription
        ? `${row.expenseCategoryName} (${row.expenseDescription})`
        : row.expenseCategoryName,
    };
  }
  if (row.matchedInvoice) {
    return { status: "Invoice payment", reference: `Invoice ${row.matchedInvoice.number}` };
  }
  if (row.matchedStripePayout) {
    return {
      status: "Stripe payout",
      reference: `Payout ${row.matchedStripePayout.payoutId}`,
    };
  }
  if (row.directorLoan) {
    return { status: "Director loan advance", reference: "" };
  }
  if (row.directorLoanRepayment) {
    return { status: "Director loan repayment", reference: "" };
  }
  if (row.treatment) {
    const label =
      row.treatment.kind === "expense-refund"
        ? `Expense refund${row.treatment.categoryName ? ` (${row.treatment.categoryName})` : ""}`
        : row.treatment.kind === "other-income"
          ? "Other income"
          : row.treatment.kind === "dividend"
            ? "Dividend"
            : row.treatment.kind === "owner-drawings"
              ? "Owner’s drawings"
              : row.treatment.kind === "owner-capital"
                ? "Owner’s capital introduced"
                : "Tax payment";
    return { status: label, reference: row.treatment.note ?? "" };
  }
  if (row.exchange) {
    return {
      status:
        row.exchange.status === "paired" ? "Currency exchange" : "Incomplete currency exchange",
      reference: row.exchange.counterpart?.account ?? "",
    };
  }
  return { status: "To review", reference: "" };
}

type PeriodInvoiceRow = {
  id: string;
  number: string;
  customer: string;
  description: string;
  currency: Currency;
  amount: string;
  issue_date: string;
  due_date: string;
  paid_date: string | null;
  voided_at: string | null;
  credit_note_number: string | null;
};

type PeriodCreditNoteRow = {
  number: string;
  original_invoice_number: string;
  issue_date: string;
  customer: string;
  reason: string;
  currency: Currency;
  gross_minor_units: string;
};

export function accountantPackStore(
  database: Pool,
  readRates = loadEcbRates,
  blobStore: ReceiptBlobStore | null = null,
  connectorRegistry?: BankConnectorRegistryMap,
) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  const readOnly = companyReadOnly(
    database,
    () => new AccountantPackError("not-found", t("server.companyUnavailable")),
  );

  return {
    async exportAccountantPack(
      userId: string,
      companyId: string,
      period: ReportPeriod,
    ): Promise<{ fileName: string; bytes: Uint8Array }> {
      if (!isValidDateRange(period, "9999-12-31")) {
        throw new AccountantPackError("validation", t("server.dateRangeInvalid"));
      }

      // Single REPEATABLE READ READ ONLY snapshot so every CSV and receipt in the ZIP agrees atomically.
      const snapshot = await readOnly(userId, companyId, async (client) => {
        const metaResult = await client.query<CompanyMeta>(
          `SELECT c.name, c.reporting_currency, c.financial_year_end_month, c.financial_year_end_day,
                  c.country_code, c.business_type,
                  b.details->>'companyNumber' AS registration_number
           FROM company c
           LEFT JOIN company_billing b ON b.company_id = c.id
           WHERE c.id = $1`,
          [companyId],
        );
        const meta = metaResult.rows[0];
        if (!meta) throw new AccountantPackError("not-found", t("server.companyUnavailable"));
        const capabilities = await readCompanyCapabilitiesInTx(client, userId, companyId);
        if (!capabilities) {
          throw new AccountantPackError("not-found", t("server.companyUnavailable"));
        }

        const pnlBase = await queryProfitAndLossSnapshot(
          client,
          companyId,
          period,
          syncedProviders,
        );
        const balanceSnapshot = await queryBalanceSheetSnapshot(
          client,
          companyId,
          period.to,
          syncedProviders,
        );
        const directorLoans = await readLoanReport(client, companyId, period.to, true);
        const bankStatements = await queryStatementReport(
          client,
          companyId,
          period.from,
          period.to,
        );
        const periodTransactions = await queryTransactions(
          client,
          companyId,
          period,
          syncedProviders,
        );

        const invoiceResult = await client.query<PeriodInvoiceRow>(
          `SELECT i.id, i.number,
                  i.terms->>'customer' AS customer,
                  i.terms->>'description' AS description,
                  i.currency,
                  i.terms->>'amount' AS amount,
                  i.terms->>'issueDate' AS issue_date,
                  i.terms->>'dueDate' AS due_date,
                  coalesce(
                    to_char(m.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
                    left(i.terms->'payment'->>'approvedAt', 10)
                  ) AS paid_date,
                  to_char(v.voided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS voided_at,
                  cn.number AS credit_note_number
           FROM invoice i
           LEFT JOIN active_invoice_payment_match m ON m.company_id = i.company_id AND m.invoice_id = i.id
           LEFT JOIN invoice_void v ON v.company_id = i.company_id AND v.invoice_id = i.id
           LEFT JOIN invoice_credit_note cn ON cn.company_id = i.company_id AND cn.invoice_id = i.id
           WHERE i.company_id = $1
             AND i.number IS NOT NULL
             AND i.terms->>'issueDate' BETWEEN $2 AND $3
           ORDER BY i.terms->>'issueDate' DESC, i.id`,
          [companyId, period.from, period.to],
        );

        const creditNoteResult = await client.query<PeriodCreditNoteRow>(
          `SELECT cn.number, i.number AS original_invoice_number, cn.issue_date::text,
                  coalesce(cn.terms->>'customer', '') AS customer,
                  cn.reason, cn.currency, cn.gross_minor_units::text
           FROM invoice_credit_note cn
           JOIN invoice i ON i.company_id = cn.company_id AND i.id = cn.invoice_id
           WHERE cn.company_id = $1 AND cn.issue_date BETWEEN $2::date AND $3::date
           ORDER BY cn.issue_date DESC, cn.id`,
          [companyId, period.from, period.to],
        );

        const txIds = [...new Set(periodTransactions.map((row) => row.id))];
        const personalIds = [
          ...new Set(
            pnlBase.approvedTransactions
              .map((row) => row.personalExpenseId)
              .filter((id): id is string => Boolean(id)),
          ),
        ];

        const receiptResult = await client.query<StoredReceiptRow>(
          `SELECT id, file_name, content_type, file_hash, uploaded_at, transaction_id, personal_expense_id, file_bytes, storage_key
           FROM receipt
           WHERE company_id = $1
             AND (
               transaction_id = ANY($2::text[])
               OR personal_expense_id = ANY($3::text[])
               OR (
                 transaction_id IS NULL
                 AND personal_expense_id IS NULL
                 AND (uploaded_at AT TIME ZONE 'UTC')::date BETWEEN $4::date AND $5::date
               )
             )
           ORDER BY uploaded_at ASC, id ASC`,
          [companyId, txIds, personalIds, period.from, period.to],
        );

        return {
          meta,
          capabilities,
          pnlBase,
          balanceSnapshot,
          directorLoans,
          bankStatements,
          periodTransactions,
          periodInvoices: invoiceResult.rows,
          periodCreditNotes: creditNoteResult.rows,
          receipts: receiptResult.rows,
        };
      });

      const {
        meta,
        capabilities,
        pnlBase,
        balanceSnapshot,
        directorLoans,
        bankStatements,
        periodTransactions,
        periodInvoices,
        periodCreditNotes,
        receipts,
      } = snapshot;

      const reportingCurrency = isAppCurrency(meta.reporting_currency)
        ? meta.reporting_currency
        : null;
      const valuation = reportingCurrency
        ? await reportingValuation(pnlBase, reportingCurrency, (from, to) =>
            readRates(database, from, to),
          )
        : null;
      const pnl = { ...pnlBase, valuation };
      const balanceSheet = {
        ...balanceSnapshot.result,
        ...(reportingCurrency
          ? {
              cashValuation: await cashValuation(
                balanceSnapshot.bank,
                period.to,
                (from, to) => readRates(database, from, to),
                reportingCurrency,
                balanceSnapshot.syncedBalances,
                syncedProviders,
              ),
            }
          : {}),
      };

      const txDates = new Map(periodTransactions.map((row) => [row.id, row.completedDate]));
      const personalDates = new Map(
        pnl.approvedTransactions
          .filter((row) => row.personalExpenseId)
          .map((row) => [row.personalExpenseId as string, row.date]),
      );

      const receiptPathsByTx = new Map<string, string[]>();
      const receiptPathsByPersonal = new Map<string, string[]>();
      const zipEntries: Zippable = {};
      const includedReceiptPaths: string[] = [];

      for (const item of receipts) {
        const linkedDate = item.transaction_id
          ? (txDates.get(item.transaction_id) ?? null)
          : item.personal_expense_id
            ? (personalDates.get(item.personal_expense_id) ?? null)
            : item.uploaded_at.toISOString().slice(0, 10);
        const entryName = safeReceiptEntryName(linkedDate, item.id, item.file_name);
        const folder =
          item.transaction_id || item.personal_expense_id ? "receipts" : "receipts/unmatched";
        const archivePath = `${folder}/${entryName}`;
        includedReceiptPaths.push(archivePath);
        const receiptBytes = await readStoredReceiptBytes(item, blobStore);
        zipEntries[archivePath] = [new Uint8Array(receiptBytes), { level: 0 }];

        if (item.transaction_id) {
          const list = receiptPathsByTx.get(item.transaction_id) ?? [];
          list.push(archivePath);
          receiptPathsByTx.set(item.transaction_id, list);
        }
        if (item.personal_expense_id) {
          const list = receiptPathsByPersonal.get(item.personal_expense_id) ?? [];
          list.push(archivePath);
          receiptPathsByPersonal.set(item.personal_expense_id, list);
        }
      }

      const pnlRows: (string | { decimal: string })[][] = [];
      for (const row of pnl.performance) {
        pnlRows.push(["Summary", row.currency, "Income", decimal(row.income)]);
        pnlRows.push(["Summary", row.currency, "Expenses", decimal(row.expenses)]);
        pnlRows.push(["Summary", row.currency, "Profit / loss", decimal(row.profit)]);
      }
      for (const row of pnl.spending) {
        pnlRows.push([
          "Spending by category",
          row.amount.currency,
          row.categoryName,
          decimal(row.amount),
        ]);
      }
      if (pnl.valuation) {
        const v = pnl.valuation;
        const section = `${v.currency} valuation`;
        if (v.income) pnlRows.push([section, v.currency, "Income", decimal(v.income)]);
        if (v.expenses) pnlRows.push([section, v.currency, "Expenses", decimal(v.expenses)]);
        if (v.profit) pnlRows.push([section, v.currency, "Profit / loss", decimal(v.profit)]);
      }
      const pnlCsv = buildCsv(["Section", "Currency", "Line", "Amount"], pnlRows);
      zipEntries["profit-and-loss.csv"] = [strToU8(pnlCsv), { level: 6 }];

      const expenseRows: (string | { decimal: string })[][] = pnl.approvedTransactions.map(
        (row) => {
          const linkedReceipts = row.personalExpenseId
            ? (receiptPathsByPersonal.get(row.personalExpenseId) ?? [])
            : (receiptPathsByTx.get(row.transactionId) ?? []);
          return [
            row.date,
            row.personalExpenseId ? "Personal expense" : "Bank / Stripe",
            row.categoryName,
            row.description,
            row.expenseDescription ?? "",
            row.amount.currency,
            decimal(row.amount),
            linkedReceipts.join("; "),
          ];
        },
      );
      const expensesCsv = buildCsv(
        [
          "Date",
          "Source",
          "Category",
          "Description",
          "Note",
          "Currency",
          "Amount",
          "Receipt files",
        ],
        expenseRows,
      );
      zipEntries["expenses.csv"] = [strToU8(expensesCsv), { level: 6 }];

      const txRows: (string | { decimal: string })[][] = periodTransactions.map((row) => {
        const classification = transactionClassification(row);
        const linkedReceipts = receiptPathsByTx.get(row.id) ?? [];
        return [
          row.completedDate,
          row.account,
          row.type,
          row.description,
          row.amount.currency,
          decimal(row.amount),
          row.balanceMissing ? "" : decimal(row.balance),
          classification.status,
          classification.reference,
          linkedReceipts.join("; "),
        ];
      });
      const transactionsCsv = buildCsv(
        [
          "Date",
          "Wallet",
          "Type",
          "Description",
          "Currency",
          "Amount",
          "Wallet balance",
          "Status",
          "Reference",
          "Receipt files",
        ],
        txRows,
      );
      zipEntries["transactions.csv"] = [strToU8(transactionsCsv), { level: 6 }];

      const invoiceRows: (string | { decimal: string })[][] = [
        ...periodInvoices.map((item) => {
          const amount = serializeMoney(parseMoney(item.amount, item.currency));
          return [
            item.number,
            item.issue_date,
            item.due_date,
            item.customer,
            item.description,
            item.currency,
            decimal(amount),
            item.voided_at
              ? "Void"
              : item.credit_note_number
                ? `Credited (${item.credit_note_number})`
                : item.paid_date
                  ? "Paid"
                  : "Unpaid",
            item.voided_at ? "" : (item.paid_date ?? ""),
          ];
        }),
        ...periodCreditNotes.map((cn) => [
          cn.number,
          cn.issue_date,
          "",
          cn.customer,
          `Credit note for ${cn.original_invoice_number}: ${cn.reason}`,
          cn.currency,
          decimal({
            currency: cn.currency,
            minorUnits: (-BigInt(cn.gross_minor_units)).toString(),
          }),
          "Credit note",
          "",
        ]),
      ];
      const invoicesCsv = buildCsv(
        [
          "Invoice number",
          "Issue date",
          "Due date",
          "Customer",
          "Description",
          "Currency",
          "Amount",
          "Status",
          "Paid date",
        ],
        invoiceRows,
      );
      zipEntries["invoices.csv"] = [strToU8(invoicesCsv), { level: 6 }];

      const loanRows: (string | { decimal: string })[][] = [];
      for (const total of directorLoans.totals) {
        loanRows.push([
          "Summary",
          period.to,
          "Lent to company",
          "Cumulative total",
          total.lent.currency,
          decimal(total.lent),
        ]);
        if (total.paidPersonally) {
          loanRows.push([
            "Summary",
            period.to,
            "Paid personally",
            "Cumulative total",
            total.paidPersonally.currency,
            decimal(total.paidPersonally),
          ]);
        }
        loanRows.push([
          "Summary",
          period.to,
          "Repaid",
          "Cumulative total",
          total.repaid.currency,
          decimal(total.repaid),
        ]);
        loanRows.push([
          "Summary",
          period.to,
          "Still owed",
          "Cumulative total",
          total.owed.currency,
          decimal(total.owed),
        ]);
        if (total.overpaid) {
          loanRows.push([
            "Summary",
            period.to,
            "Overpaid",
            "Cumulative total",
            total.overpaid.currency,
            decimal(total.overpaid),
          ]);
        }
      }
      for (const entry of directorLoans.entries) {
        loanRows.push([
          "Entry",
          entry.date,
          entry.kind,
          entry.label,
          entry.amount.currency,
          decimal(entry.amount),
        ]);
      }
      const includeDirectorLoans =
        isFeatureAccessible(capabilities.directorLoans.report) || directorLoans.entries.length > 0;
      if (includeDirectorLoans) {
        const directorLoansCsv = buildCsv(
          ["Row type", "Date", "Kind", "Description", "Currency", "Amount"],
          loanRows,
        );
        zipEntries["director-loans.csv"] = [strToU8(directorLoansCsv), { level: 6 }];
      }

      const statementRows: (string | { decimal: string })[][] = bankStatements.map((row) => [
        row.account,
        row.currency,
        row.firstDate,
        row.lastDate,
        String(row.rowCount),
        row.opening ? decimal(row.opening) : "",
        decimal(row.moneyIn),
        decimal(row.moneyOut),
        row.closing ? decimal(row.closing) : "",
      ]);
      const bankStatementsCsv = buildCsv(
        [
          "Wallet",
          "Currency",
          "First date",
          "Last date",
          "Transactions",
          "Opening balance",
          "Money in",
          "Money out",
          "Closing balance",
        ],
        statementRows,
      );
      zipEntries["bank-statements.csv"] = [strToU8(bankStatementsCsv), { level: 6 }];

      const balanceSheetCsv = formatBalanceSheetCsv(balanceSheet, period.to);
      if (balanceSheetCsv) {
        zipEntries["balance-sheet.csv"] = [strToU8(balanceSheetCsv), { level: 6 }];
      }

      let includedCashValuation = false;
      if (balanceSheet.cashValuation && balanceSheet.cashValuation.wallets.length > 0) {
        const rateBasis = (
          rate: NonNullable<typeof balanceSheet.cashValuation>["wallets"][number]["rate"],
        ): string => {
          if (!rate) return "";
          if (rate.method === "triangulated") {
            const legs = rate.legs?.map((l) => `1 ${l.from}=${l.rate} ${l.to}`).join("; ");
            const via = rate.pivotCurrency ? ` via ${rate.pivotCurrency}` : "";
            return legs ? `ECB derived${via} (${legs})` : `ECB derived${via}`;
          }
          if (rate.method === "inverse") {
            const leg = rate.legs?.[0];
            return leg ? `ECB inverse (1 ${leg.from}=${leg.rate} ${leg.to})` : "ECB inverse";
          }
          return "ECB direct";
        };
        const cashRows: (string | { decimal: string })[][] = balanceSheet.cashValuation.wallets.map(
          (w) => [
            w.account,
            w.amount?.currency ?? "",
            w.observedDate ?? "",
            w.amount ? decimal(w.amount) : "",
            w.rate?.baseUnitsPerUnit ?? "",
            rateBasis(w.rate),
            w.rate?.date ?? "",
            w.converted ? decimal(w.converted) : "",
            w.issue ?? "valued",
          ],
        );
        if (balanceSheet.cashValuation.total) {
          cashRows.push([
            "Total",
            balanceSheet.cashValuation.currency,
            period.to,
            "",
            "",
            "",
            "",
            decimal(balanceSheet.cashValuation.total),
            "total",
          ]);
        }
        const cashCsv = buildCsv(
          [
            "Wallet",
            "Currency",
            "Observed date",
            "Original balance",
            "Exchange rate",
            "Rate basis",
            "Rate date",
            `Valued (${balanceSheet.cashValuation.currency})`,
            "Status",
          ],
          cashRows,
        );
        zipEntries["cash-valuation.csv"] = [strToU8(cashCsv), { level: 6 }];
        includedCashValuation = true;
      }

      const manifestLines = [
        `Ambial Accountant Export Pack`,
        `=============================`,
        ``,
        `Company: ${meta.name}`,
        ...(meta.registration_number ? [`Registration number: ${meta.registration_number}`] : []),
        ...(meta.country_code
          ? [`Profile: ${meta.country_code}${meta.business_type ? ` (${meta.business_type})` : ""}`]
          : []),
        `Reporting currency: ${meta.reporting_currency}`,
        `Financial year end: ${formatFinancialYearEnd({ month: meta.financial_year_end_month, day: meta.financial_year_end_day })}`,
        `Period: ${period.from} to ${period.to}`,
        `Generated (UTC): ${new Date().toISOString()}`,
        ``,
        `Summary`,
        `-------`,
        `- Bank statement transactions in period: ${periodTransactions.length}`,
        `- Approved expenses & fees in period: ${pnl.approvedTransactions.length}`,
        `- Issued invoices in period: ${periodInvoices.length}`,
        `- Direct / Stripe income lines in period: ${pnl.otherIncome?.length ?? 0}`,
        `- Supporting receipt files included: ${includedReceiptPaths.length}`,
        ...(pnl.pendingReviewCount > 0
          ? [
              ``,
              `WARNING: ${pnl.pendingReviewCount} bank transaction(s) in this period are still marked "To review".`,
              `Unreviewed transactions appear in transactions.csv but are excluded from profit-and-loss.csv and expenses.csv.`,
            ]
          : []),
        ``,
        `Files included`,
        `--------------`,
        `- profit-and-loss.csv: Income, expenses, profit/loss, category totals and ${meta.reporting_currency} valuation (if available).`,
        `- expenses.csv: Itemised approved bank expenses, personal expenses, Stripe fees and expense refunds.`,
        `- transactions.csv: All imported bank statement rows in the period with classification status and receipt links.`,
        `- invoices.csv: All issued invoices in the period with payment status.`,
        ...(includeDirectorLoans
          ? [
              `- director-loans.csv: Cumulative director loan account balances and movements through ${period.to}.`,
            ]
          : []),
        `- bank-statements.csv: Opening, money in, money out and closing balances per wallet.`,
        ...(balanceSheetCsv
          ? [`- balance-sheet.csv: Balance sheet as at ${period.to}.`]
          : [
              `- balance-sheet.csv: Omitted because the single-currency balance sheet as at ${period.to} is incomplete or multi-currency (${balanceSheet.issues.join(", ") || "no single-currency lines"}).`,
            ]),
        ...(includedCashValuation
          ? [
              `- cash-valuation.csv: Latest wallet balances valued in ${balanceSheet.cashValuation?.currency} as at ${period.to}.`,
            ]
          : []),
        ...(includedReceiptPaths.length > 0
          ? [
              `- receipts/: ${includedReceiptPaths.length} supporting receipt file(s) referenced from expenses.csv and transactions.csv.`,
            ]
          : [`- receipts/: No receipt files matched this period.`]),
        ``,
      ];
      zipEntries["README.txt"] = [strToU8(`${manifestLines.join("\r\n")}\r\n`), { level: 6 }];

      const bytes = await new Promise<Uint8Array>((resolve, reject) => {
        zip(zipEntries, (error, data) => {
          if (error) reject(error);
          else resolve(data);
        });
      });
      const fileName = `ambial-${slugifyFileName(meta.name)}-${period.from}-to-${period.to}.zip`;
      return { fileName, bytes };
    },
  };
}
