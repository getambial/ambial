import { t } from "@/i18n/server";
import "server-only";

import type { CountryPackRegistry } from "@ambial/core/country";
import type { PoolClient } from "pg";
import type { CompanyRole } from "../../lib/company-capabilities";
import { countryPackRegistry } from "../../lib/country-packs";
import type { RecordExpensesInput } from "../../lib/expenses";
import { compareCodeUnits, validateIdempotencyKey } from "../idempotency-key";
import { findActiveClassification } from "../imports/classification-guard";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import {
  activeExpenseCategory,
  ExpenseStoreError,
  type ExpenseTransaction,
  insertExpense,
  validateExpenseDetails,
} from "./approval";

export async function recordExpenses(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: RecordExpensesInput,
  role: CompanyRole,
  registry: CountryPackRegistry = countryPackRegistry,
): Promise<void> {
  const approvalId = validateIdempotencyKey(input?.approvalId, 128);
  if (!approvalId) throw new ExpenseStoreError("validation", t("server.expenseApprovalRequired"));
  const expenseDescription = validateExpenseDetails(input);
  if (
    !Array.isArray(input.transactions) ||
    !input.transactions.length ||
    input.transactions.some(
      (transaction) =>
        !transaction ||
        typeof transaction.transactionId !== "string" ||
        !transaction.transactionId.trim() ||
        typeof transaction.evidenceHash !== "string" ||
        !transaction.evidenceHash.trim(),
    ) ||
    new Set(input.transactions.map((transaction) => transaction.transactionId)).size !==
      input.transactions.length
  )
    throw new ExpenseStoreError("validation", t("server.expenseTransactionsRequired"));
  const transactions = [...input.transactions].sort((a, b) =>
    compareCodeUnits(a.transactionId, b.transactionId),
  );
  const vatRateId = input.vatRateId?.trim() || undefined;
  const confirmation = JSON.stringify({
    transactions: transactions.map(({ transactionId, evidenceHash }) => ({
      transactionId,
      evidenceHash,
    })),
    category: input.category,
    categoryName: input.categoryName,
    expenseDescription,
    ...(vatRateId ? { vatRateId } : {}),
  });
  const receipt = await client.query(
    "INSERT INTO statement_expense_batch_approval (company_id, approved_by, approval_id, confirmation) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING RETURNING approval_id",
    [companyId, userId, approvalId, confirmation],
  );
  if (!receipt.rowCount) {
    const previous = await client.query<{ matches: boolean }>(
      "SELECT confirmation = $4::jsonb AS matches FROM statement_expense_batch_approval WHERE company_id = $1 AND approved_by = $2 AND approval_id = $3",
      [companyId, userId, approvalId, confirmation],
    );
    if (!previous.rows[0]?.matches)
      throw new ExpenseStoreError("conflict", t("server.expenseApprovalConflict"));
    return;
  }
  const lockDate = await readCompanyLockDate(client, companyId);
  const transactionIds = transactions.map((transaction) => transaction.transactionId);
  const locked = await client.query<ExpenseTransaction & { id: string }>(
    "SELECT id, evidence, evidence_hash, provider FROM statement_transaction WHERE company_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE",
    [companyId, transactionIds],
  );
  if (locked.rows.length !== transactions.length)
    throw new ExpenseStoreError("not-found", t("server.transactionUnavailable"));
  assertDatesAfterLock(
    lockDate,
    locked.rows.map((row) => row.evidence.completedDate),
    (message) => new ExpenseStoreError("conflict", message),
  );
  const existing = await findActiveClassification(client, companyId, transactionIds);
  if (existing)
    throw new ExpenseStoreError("conflict", t("server.expenseTransactionAlreadyRecorded"));
  const categoryName = await activeExpenseCategory(client, companyId, input);
  const evidenceById = new Map(locked.rows.map((transaction) => [transaction.id, transaction]));
  for (const transaction of transactions) {
    const row = evidenceById.get(transaction.transactionId);
    if (!row || row.evidence_hash !== transaction.evidenceHash)
      throw new ExpenseStoreError("conflict", t("server.expenseTransactionChanged"));
    await insertExpense(
      client,
      userId,
      companyId,
      { ...transaction, category: input.category, categoryName, vatRateId },
      row,
      expenseDescription,
      categoryName,
      undefined,
      role,
      registry,
    );
  }
}
