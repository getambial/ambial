import "server-only";

import type { PoolClient } from "pg";
import { t } from "@/i18n/server";
import type { ChangeExpenseCategoriesInput } from "../../lib/expenses";
import { activeExpenseCategory, ExpenseStoreError } from "./approval";
import { compareCodeUnits, ECMA_TRIM_CHARS, validateIdempotencyKey } from "../idempotency-key";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";

export async function changeExpenseCategories(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: ChangeExpenseCategoriesInput,
): Promise<void> {
  const rawApprovalId = validateIdempotencyKey(input?.approvalId);
  if (!rawApprovalId)
    throw new ExpenseStoreError("validation", t("server.expenseApprovalRequired"));
  const canonicalApprovalId = rawApprovalId.trim();
  if (
    typeof input.category !== "string" ||
    !input.category.trim() ||
    typeof input.categoryName !== "string" ||
    !input.categoryName.trim() ||
    !Array.isArray(input.transactions) ||
    !input.transactions.length ||
    input.transactions.some(
      (row) =>
        !row ||
        typeof row.transactionId !== "string" ||
        !row.transactionId.trim() ||
        typeof row.evidenceHash !== "string" ||
        !row.evidenceHash.trim() ||
        typeof row.category !== "string" ||
        !row.category.trim() ||
        typeof row.categoryName !== "string" ||
        !row.categoryName.trim() ||
        !Number.isSafeInteger(row.categoryRevision) ||
        row.categoryRevision < 0 ||
        row.categoryRevision >= 2147483647 ||
        !Number.isSafeInteger(row.approvalGeneration) ||
        row.approvalGeneration < 1 ||
        row.approvalGeneration >= 2147483647,
    ) ||
    new Set(input.transactions.map((row) => row.transactionId)).size !== input.transactions.length
  )
    throw new ExpenseStoreError("validation", t("server.expenseCategoryChangeRequired"));
  const transactions = [...input.transactions].sort((a, b) =>
    compareCodeUnits(a.transactionId, b.transactionId),
  );
  const confirmation = JSON.stringify({
    transactions: transactions.map(
      ({
        transactionId,
        evidenceHash,
        category,
        categoryName,
        categoryRevision,
        approvalGeneration,
      }) => ({
        transactionId,
        evidenceHash,
        category,
        categoryName,
        categoryRevision,
        approvalGeneration,
      }),
    ),
    category: input.category,
    categoryName: input.categoryName,
  });
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(["category-change", companyId, userId, canonicalApprovalId]),
  ]);
  const existingReceipts = await client.query<{ approval_id: string; matches: boolean }>(
    `SELECT approval_id, confirmation = $5::jsonb AS matches
     FROM statement_expense_category_approval
     WHERE company_id = $1 AND approved_by = $2
       AND (approval_id = $3 OR btrim(approval_id, $6) = $4)`,
    [companyId, userId, rawApprovalId, canonicalApprovalId, confirmation, ECMA_TRIM_CHARS],
  );
  if (existingReceipts.rows.length > 0) {
    const exact = existingReceipts.rows.find((row) => row.approval_id === rawApprovalId);
    const matched =
      exact ?? (existingReceipts.rows.length === 1 ? existingReceipts.rows[0] : undefined);
    if (!matched?.matches) {
      throw new ExpenseStoreError("conflict", t("server.expenseApprovalConflict"));
    }
    return;
  }
  const receipt = await client.query(
    `INSERT INTO statement_expense_category_approval (company_id, approved_by, approval_id, confirmation)
     VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING RETURNING approval_id`,
    [companyId, userId, canonicalApprovalId, confirmation],
  );
  if (!receipt.rowCount) {
    throw new ExpenseStoreError("conflict", t("server.expenseApprovalConflict"));
  }
  const lockDate = await readCompanyLockDate(client, companyId);
  const transactionIds = transactions.map((row) => row.transactionId);
  const locked = await client.query<{
    id: string;
    evidence_hash: string;
    completed_date: string;
  }>(
    `SELECT id, evidence_hash, completed_date::text FROM statement_transaction
     WHERE company_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE`,
    [companyId, transactionIds],
  );
  if (locked.rows.length !== transactions.length)
    throw new ExpenseStoreError("not-found", t("server.expenseCategoryChangeUnavailable"));
  assertDatesAfterLock(
    lockDate,
    locked.rows.map((row) => row.completed_date),
    (message) => new ExpenseStoreError("conflict", message),
  );
  const current = await client.query<{
    transaction_id: string;
    evidence_hash: string;
    category: string;
    category_name: string;
    category_revision: number;
    approval_generation: number;
  }>(
    `SELECT e.transaction_id, e.evidence_hash, e.category, e.category_revision,
            e.approval_generation, c.name AS category_name
     FROM current_statement_expense e
     JOIN company_expense_category c ON c.company_id = e.company_id AND c.id = e.category
     WHERE e.company_id = $1 AND e.transaction_id = ANY($2::text[])
       AND NOT EXISTS (SELECT 1 FROM active_director_loan_repayment r WHERE r.company_id = e.company_id AND r.transaction_id = e.transaction_id)
       AND NOT EXISTS (SELECT 1 FROM active_director_loan_advance a WHERE a.company_id = e.company_id AND a.transaction_id = e.transaction_id)
       AND NOT EXISTS (SELECT 1 FROM active_invoice_payment_match m WHERE m.company_id = e.company_id AND m.transaction_id = e.transaction_id)
     FOR SHARE OF c`,
    [companyId, transactionIds],
  );
  if (current.rows.length !== transactions.length)
    throw new ExpenseStoreError("not-found", t("server.expenseCategoryChangeUnavailable"));
  const sourceById = new Map(locked.rows.map((row) => [row.id, row]));
  const expenseById = new Map(current.rows.map((row) => [row.transaction_id, row]));
  const categoryName = await activeExpenseCategory(client, companyId, input);
  for (const transaction of transactions) {
    const expense = expenseById.get(transaction.transactionId);
    if (
      !expense ||
      expense.evidence_hash !== transaction.evidenceHash ||
      sourceById.get(transaction.transactionId)?.evidence_hash !== transaction.evidenceHash ||
      expense.category !== transaction.category ||
      expense.category_name !== transaction.categoryName ||
      expense.category_revision !== transaction.categoryRevision ||
      expense.approval_generation !== transaction.approvalGeneration
    )
      throw new ExpenseStoreError("conflict", t("server.expenseCategoryChangeStale"));
  }
  const changes = transactions.filter((transaction) => transaction.category !== input.category);
  if (!changes.length)
    throw new ExpenseStoreError("validation", t("server.expenseCategoryChangeRequired"));
  for (const transaction of changes) {
    const expense = expenseById.get(transaction.transactionId);
    if (!expense)
      throw new ExpenseStoreError("not-found", t("server.expenseCategoryChangeUnavailable"));
    await client.query(
      `INSERT INTO statement_expense_category_change
         (company_id, transaction_id, revision, from_category, from_category_name,
          to_category, to_category_name, changed_by, approval_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        companyId,
        transaction.transactionId,
        transaction.categoryRevision + 1,
        expense.category,
        expense.category_name,
        input.category,
        categoryName,
        userId,
        canonicalApprovalId,
      ],
    );
  }
}
