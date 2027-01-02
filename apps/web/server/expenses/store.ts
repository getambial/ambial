import { t } from "@/i18n/server";
import "server-only";

import type { CountryPackRegistry } from "@ambial/core/country";
import type { Currency } from "@ambial/core/money";
import type { Pool } from "pg";
import { countryPackRegistry } from "../../lib/country-packs";
import type {
  ApprovedExpense,
  ChangeExpenseCategoriesInput,
  ExpenseReport,
  RecordExpenseInput,
  RecordExpensesInput,
} from "../../lib/expenses";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { findActiveClassification } from "../imports/classification-guard";
import { MAX_NEW_RECEIPT_KEY_LENGTH, normalizeTrimmedIdempotencyKey } from "../idempotency-key";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { isStatementPayment } from "../imports/statement-payment";
import { isIncomingCreditMovement } from "../imports/statement-treatment";
import { statementExpenseAmount } from "../imports/expense-amount";

import {
  activeExpenseCategory,
  ExpenseStoreError,
  insertExpenseRecord,
  validateExpenseDetails,
} from "./approval";
import { recordExpenses } from "./record-expenses";
import { changeExpenseCategories } from "./change-categories";

export { ExpenseStoreError } from "./approval";

type ExpenseRow = {
  transaction_id: string;
  description: string;
  expense_description: string | null;
  expense_date: string;
  category: string;
  category_name: string | null;
  currency: Currency;
  minor_units: string;
  evidence_hash: string;
  vat_rate_id?: string | null;
};
function approved(row: ExpenseRow): ApprovedExpense {
  return {
    transactionId: row.transaction_id,
    description: row.description,
    ...(row.expense_description ? { expenseDescription: row.expense_description } : {}),
    date: row.expense_date,
    category: row.category,
    categoryName: row.category_name ?? "Category unavailable",
    amount: { currency: row.currency, minorUnits: row.minor_units },
    ...(row.vat_rate_id ? { vatRateId: row.vat_rate_id } : {}),
  };
}
function validDate(value: string) {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    value >= "0001-01-01" &&
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}
export function expenseStore(
  database: Pool,
  registry: CountryPackRegistry = countryPackRegistry,
  connectorRegistry?: BankConnectorRegistryMap,
) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  const unavailable = () => new ExpenseStoreError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new ExpenseStoreError("validation", t("server.insufficientPermission"));
  const write = companyWrite(database, unavailable, forbidden);
  const readOnly = companyReadOnly(database, unavailable);
  return {
    async recordExpense(
      userId: string,
      companyId: string,
      input: RecordExpenseInput,
    ): Promise<ApprovedExpense> {
      return write(userId, companyId, "bookkeeping.write", async (client, role) => {
        const approvalId = normalizeTrimmedIdempotencyKey(
          input?.approvalId,
          MAX_NEW_RECEIPT_KEY_LENGTH,
        );
        if (!approvalId) {
          throw new ExpenseStoreError("validation", t("server.expenseApprovalRequired"));
        }
        const expenseDescription = validateExpenseDetails(input);
        const requestedVatRateId = input.vatRateId?.trim() || null;
        const confirmation = JSON.stringify({
          transactionId: input.transactionId,
          evidenceHash: input.evidenceHash,
          category: input.category,
          categoryName: input.categoryName,
          expenseDescription,
          vatRateId: requestedVatRateId,
        });
        const receipt = await client.query(
          `INSERT INTO statement_expense_approval (company_id, approved_by, approval_id, confirmation)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT DO NOTHING
           RETURNING approval_id`,
          [companyId, userId, approvalId, confirmation],
        );
        const alreadyClaimed = !receipt.rowCount;
        let priorGeneration: number | null = null;
        if (alreadyClaimed) {
          const prior = await client.query<{
            matches: boolean;
            approval_generation: number | null;
          }>(
            `SELECT confirmation = $4::jsonb AS matches, approval_generation
             FROM statement_expense_approval
             WHERE company_id = $1 AND approved_by = $2 AND approval_id = $3`,
            [companyId, userId, approvalId, confirmation],
          );
          if (!prior.rows[0]?.matches) {
            throw new ExpenseStoreError("conflict", t("server.expenseApprovalConflict"));
          }
          priorGeneration = prior.rows[0].approval_generation;
        }
        const lockDate = await readCompanyLockDate(client, companyId);
        const transaction = await client.query<{
          evidence: SerializedStatementRow;
          evidence_hash: string;
          provider: string;
        }>(
          "SELECT evidence, evidence_hash, provider FROM statement_transaction WHERE id = $1 AND company_id = $2 FOR UPDATE",
          [input.transactionId, companyId],
        );
        const row = transaction.rows[0];
        if (!row) throw new ExpenseStoreError("not-found", t("server.transactionUnavailable"));
        if (row.evidence_hash !== input.evidenceHash)
          throw new ExpenseStoreError("conflict", t("server.transactionEvidenceChanged"));
        const existing = await client.query<
          ExpenseRow & { original_category: string; approval_generation: number }
        >(
          "SELECT e.transaction_id, e.description, e.expense_description, e.expense_date::text, e.category, e.original_category, e.approval_generation, c.name AS category_name, e.currency, e.minor_units, e.evidence_hash, e.vat_rate_id FROM current_statement_expense e LEFT JOIN company_expense_category c ON c.company_id = e.company_id AND c.id = e.category WHERE e.transaction_id = $1 AND e.company_id = $2",
          [input.transactionId, companyId],
        );
        const saved = existing.rows[0];
        if (alreadyClaimed) {
          if (!saved || priorGeneration === null || saved.approval_generation !== priorGeneration) {
            throw new ExpenseStoreError("conflict", t("server.expenseApprovalAlreadyReversed"));
          }
          return approved(saved);
        }
        if (saved) {
          throw new ExpenseStoreError("conflict", t("server.transactionDetailsConflict"));
        }
        assertDatesAfterLock(
          lockDate,
          row.evidence.completedDate,
          (message) => new ExpenseStoreError("conflict", message),
        );
        const conflict = await findActiveClassification(
          client,
          companyId,
          [input.transactionId],
          ["expense"],
        );
        if (conflict)
          throw new ExpenseStoreError(
            "conflict",
            conflict.kind === "loan-repayment"
              ? t("server.paymentAlreadyLoanRepayment")
              : t("server.treatmentAlreadyClassified"),
          );
        const categoryName = await activeExpenseCategory(client, companyId, input);
        const recorded = await insertExpenseRecord(
          client,
          userId,
          companyId,
          input,
          row,
          expenseDescription,
          categoryName,
          undefined,
          role,
          registry,
          syncedProviders,
        );
        await client.query(
          `UPDATE statement_expense_approval
           SET approval_generation = $4
           WHERE company_id = $1 AND approved_by = $2 AND approval_id = $3`,
          [companyId, userId, approvalId, recorded.approvalGeneration],
        );
        return recorded.expense;
      });
    },
    async recordExpenses(
      userId: string,
      companyId: string,
      input: RecordExpensesInput,
    ): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", (client, role) =>
        recordExpenses(client, userId, companyId, input, role, registry, syncedProviders),
      );
    },
    async changeExpenseCategories(
      userId: string,
      companyId: string,
      input: ChangeExpenseCategoriesInput,
    ): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", (client) =>
        changeExpenseCategories(client, userId, companyId, input),
      );
    },
    async countPendingReview(userId: string, companyId: string): Promise<number> {
      return readOnly(userId, companyId, async (client) => {
        const rows = await client.query<{
          provider: string;
          type: string;
          amount: SerializedStatementRow["amount"];
          payment_amount: SerializedStatementRow["paymentAmount"];
          original_amount: SerializedStatementRow["originalAmount"];
          fee: SerializedStatementRow["fee"];
          exchange_rate: string | null;
        }>(
          `SELECT t.provider,
                  t.evidence->>'type' AS type,
                  t.evidence->'amount' AS amount,
                  t.evidence->'paymentAmount' AS payment_amount,
                  t.evidence->'originalAmount' AS original_amount,
                  t.evidence->'fee' AS fee,
                  t.evidence->>'exchangeRate' AS exchange_rate
           FROM statement_transaction t
           WHERE t.company_id = $1
             AND NOT EXISTS (SELECT 1 FROM current_statement_expense e WHERE e.company_id = t.company_id AND e.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_statement_treatment s WHERE s.company_id = t.company_id AND s.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_stripe_payout_match sp WHERE sp.company_id = t.company_id AND sp.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_director_loan_repayment r WHERE r.company_id = t.company_id AND r.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_director_loan_advance a WHERE a.company_id = t.company_id AND a.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_invoice_payment_match m WHERE m.company_id = t.company_id AND m.transaction_id = t.id)`,
          [companyId],
        );
        let count = 0;
        for (const row of rows.rows) {
          const movement = {
            type: row.type,
            amount: row.amount,
            paymentAmount: row.payment_amount,
            originalAmount: row.original_amount,
            fee: row.fee,
            exchangeRate: row.exchange_rate,
          };
          if (
            statementExpenseAmount(row.provider, movement, syncedProviders) ||
            isStatementPayment(row.provider, movement.type, movement.amount, syncedProviders) ||
            isIncomingCreditMovement(row.provider, movement, syncedProviders)
          )
            count += 1;
        }
        return count;
      });
    },
    async loadExpenseReport(
      userId: string,
      companyId: string,
      period: { from: string; to: string },
    ): Promise<ExpenseReport> {
      return readOnly(userId, companyId, async (client) => {
        if (!validDate(period.from) || !validDate(period.to) || period.from > period.to)
          throw new ExpenseStoreError("validation", t("server.dateRangeInvalid"));
        const rows = await client.query<{
          evidence: SerializedStatementRow;
          provider: string;
          expense: ExpenseRow | null;
        }>(
          `SELECT t.evidence, t.provider, CASE WHEN e.transaction_id IS NULL THEN NULL ELSE
             jsonb_build_object('transaction_id', e.transaction_id, 'description', e.description, 'expense_description', e.expense_description, 'expense_date', e.expense_date::text, 'category', e.category, 'category_name', c.name, 'currency', e.currency, 'minor_units', e.minor_units, 'evidence_hash', e.evidence_hash) END AS expense
           FROM statement_transaction t LEFT JOIN current_statement_expense e ON e.transaction_id = t.id AND e.company_id = t.company_id
           LEFT JOIN company_expense_category c ON c.company_id = e.company_id AND c.id = e.category
           WHERE t.company_id = $1 AND t.completed_date BETWEEN $2::date AND $3::date
             AND NOT EXISTS (SELECT 1 FROM active_statement_treatment s WHERE s.company_id = t.company_id AND s.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_stripe_payout_match sp WHERE sp.company_id = t.company_id AND sp.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_director_loan_repayment r WHERE r.company_id = t.company_id AND r.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_director_loan_advance a WHERE a.company_id = t.company_id AND a.transaction_id = t.id)
             AND NOT EXISTS (SELECT 1 FROM active_invoice_payment_match m WHERE m.company_id = t.company_id AND m.transaction_id = t.id)
           ORDER BY t.completed_date DESC, t.row_number, t.id`,
          [companyId, period.from, period.to],
        );
        const report: ExpenseReport = { approved: [], pendingCount: 0 };
        for (const row of rows.rows) {
          if (row.expense) report.approved.push(approved(row.expense));
          else if (
            statementExpenseAmount(row.provider, row.evidence, syncedProviders) ||
            isStatementPayment(
              row.provider,
              row.evidence.type,
              row.evidence.amount,
              syncedProviders,
            ) ||
            isIncomingCreditMovement(row.provider, row.evidence, syncedProviders)
          )
            report.pendingCount += 1;
        }
        const refunds = await client.query<ExpenseRow>(
          `SELECT s.transaction_id, s.description, s.note AS expense_description, s.treatment_date::text AS expense_date,
                  s.category, c.name AS category_name, s.currency, ('-' || s.minor_units) AS minor_units, s.evidence_hash
           FROM active_statement_treatment s
           LEFT JOIN company_expense_category c ON c.company_id = s.company_id AND c.id = s.category
           WHERE s.company_id = $1 AND s.kind = 'expense-refund' AND s.treatment_date BETWEEN $2::date AND $3::date`,
          [companyId, period.from, period.to],
        );
        for (const row of refunds.rows) report.approved.push(approved(row));
        const stripeFees = await client.query<ExpenseRow>(
          `SELECT sp.transaction_id, ('Stripe fees · ' || sp.payout_id) AS description,
                  NULL::text AS expense_description, t.completed_date::text AS expense_date,
                  'bank-fees' AS category, c.name AS category_name, sp.currency,
                  sp.fees_minor_units::text AS minor_units, sp.evidence_hash
           FROM active_stripe_payout_match sp
           JOIN statement_transaction t ON t.company_id = sp.company_id AND t.id = sp.transaction_id
           LEFT JOIN company_expense_category c ON c.company_id = sp.company_id AND c.id = 'bank-fees'
           WHERE sp.company_id = $1 AND sp.fees_minor_units > 0 AND t.completed_date BETWEEN $2::date AND $3::date`,
          [companyId, period.from, period.to],
        );
        for (const row of stripeFees.rows) report.approved.push(approved(row));
        const personal = await client.query<{
          id: string;
          supplier: string;
          purpose: string;
          expense_date: string;
          category: string;
          category_name: string;
          currency: Currency;
          minor_units: string;
        }>(
          `SELECT p.id, p.supplier, p.purpose, p.expense_date::text, p.category,
             c.name AS category_name, p.currency, p.minor_units::text
           FROM personal_expense p
           JOIN company_expense_category c ON c.company_id = p.company_id AND c.id = p.category
           WHERE p.company_id = $1 AND p.expense_date BETWEEN $2::date AND $3::date
             AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
           ORDER BY p.expense_date DESC, p.id`,
          [companyId, period.from, period.to],
        );
        report.approved.push(
          ...personal.rows.map(
            (row): ApprovedExpense => ({
              transactionId: row.id,
              personalExpenseId: row.id,
              description: row.supplier,
              expenseDescription: row.purpose,
              date: row.expense_date,
              category: row.category,
              categoryName: row.category_name,
              amount: { currency: row.currency, minorUnits: row.minor_units },
            }),
          ),
        );
        report.approved.sort((a, b) => b.date.localeCompare(a.date));
        return report;
      });
    },
  };
}
