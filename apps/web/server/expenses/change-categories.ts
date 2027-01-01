import "server-only";

import type { PoolClient } from "pg";
import { t } from "@/i18n/server";
import type { ChangeExpenseCategoriesInput } from "../../lib/expenses";
import { activeExpenseCategory, ExpenseStoreError } from "./approval";
import { compareCodeUnits, ECMA_TRIM_CHARS, validateIdempotencyKey } from "../idempotency-key";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";

type StoredCategoryConfirmation = {
  category?: unknown;
  categoryName?: unknown;
  transactions?: unknown;
};

function isValidApprovalGeneration(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value < 2147483647
  );
}

function matchesCategoryConfirmation(
  stored: unknown,
  incoming: {
    category: string;
    categoryName: string;
    transactions: Array<{
      transactionId: string;
      evidenceHash: string;
      category: string;
      categoryName: string;
      categoryRevision: number;
      approvalGeneration: number | undefined;
    }>;
  },
): boolean {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
  const candidate = stored as StoredCategoryConfirmation;
  const allowedTopKeys = new Set(["category", "categoryName", "transactions"]);
  if (Object.keys(candidate).some((key) => !allowedTopKeys.has(key))) return false;
  if (
    candidate.category !== incoming.category ||
    candidate.categoryName !== incoming.categoryName ||
    !Array.isArray(candidate.transactions) ||
    candidate.transactions.length !== incoming.transactions.length
  ) {
    return false;
  }
  const storedItems: Array<Record<string, unknown>> = [];
  for (const item of candidate.transactions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    if (typeof record.transactionId !== "string") return false;
    storedItems.push(record);
  }
  storedItems.sort((a, b) => compareCodeUnits(String(a.transactionId), String(b.transactionId)));
  const allowedItemKeys = new Set([
    "transactionId",
    "evidenceHash",
    "category",
    "categoryName",
    "categoryRevision",
    "approvalGeneration",
  ]);
  for (let i = 0; i < incoming.transactions.length; i += 1) {
    const expected = incoming.transactions[i];
    const actual = storedItems[i];
    if (!expected || !actual) return false;
    if (Object.keys(actual).some((key) => !allowedItemKeys.has(key))) return false;
    if (
      actual.transactionId !== expected.transactionId ||
      actual.evidenceHash !== expected.evidenceHash ||
      actual.category !== expected.category ||
      actual.categoryName !== expected.categoryName ||
      actual.categoryRevision !== expected.categoryRevision
    ) {
      return false;
    }
    if ("approvalGeneration" in actual && actual.approvalGeneration !== undefined) {
      if (actual.approvalGeneration !== expected.approvalGeneration) return false;
    } else if (expected.approvalGeneration !== undefined && expected.approvalGeneration !== 1) {
      return false;
    }
  }
  return true;
}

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
    input.transactions.some((row) => {
      if (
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
        row.categoryRevision >= 2147483647
      ) {
        return true;
      }
      const generation = (row as { approvalGeneration?: unknown }).approvalGeneration;
      return generation !== undefined && !isValidApprovalGeneration(generation);
    }) ||
    new Set(input.transactions.map((row) => row.transactionId)).size !== input.transactions.length
  )
    throw new ExpenseStoreError("validation", t("server.expenseCategoryChangeRequired"));
  const sortedInputs = [...input.transactions]
    .sort((a, b) => compareCodeUnits(a.transactionId, b.transactionId))
    .map((row) => {
      const generation = (row as { approvalGeneration?: unknown }).approvalGeneration;
      return {
        transactionId: row.transactionId,
        evidenceHash: row.evidenceHash,
        category: row.category,
        categoryName: row.categoryName,
        categoryRevision: row.categoryRevision,
        approvalGeneration: isValidApprovalGeneration(generation) ? generation : undefined,
      };
    });
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(["category-change", companyId, userId, canonicalApprovalId]),
  ]);
  const existingReceipts = await client.query<{ approval_id: string; confirmation: unknown }>(
    `SELECT approval_id, confirmation
     FROM statement_expense_category_approval
     WHERE company_id = $1 AND approved_by = $2
       AND (approval_id = $3 OR btrim(approval_id, $5) = $4)`,
    [companyId, userId, rawApprovalId, canonicalApprovalId, ECMA_TRIM_CHARS],
  );
  if (existingReceipts.rows.length > 0) {
    const exact = existingReceipts.rows.find((row) => row.approval_id === rawApprovalId);
    const matched =
      exact ?? (existingReceipts.rows.length === 1 ? existingReceipts.rows[0] : undefined);
    if (
      !matched ||
      !matchesCategoryConfirmation(matched.confirmation, {
        category: input.category,
        categoryName: input.categoryName,
        transactions: sortedInputs,
      })
    ) {
      throw new ExpenseStoreError("conflict", t("server.expenseApprovalConflict"));
    }
    return;
  }
  if (sortedInputs.some((row) => row.approvalGeneration === undefined)) {
    throw new ExpenseStoreError("validation", t("server.expenseCategoryChangeRequired"));
  }
  const transactions = sortedInputs.map((row) => ({
    ...row,
    approvalGeneration: row.approvalGeneration as number,
  }));
  const confirmation = JSON.stringify({
    transactions,
    category: input.category,
    categoryName: input.categoryName,
  });
  let receipt: { rowCount: number | null };
  try {
    receipt = await client.query(
      `INSERT INTO statement_expense_category_approval (company_id, approved_by, approval_id, confirmation)
       VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING RETURNING approval_id`,
      [companyId, userId, canonicalApprovalId, confirmation],
    );
  } catch (error) {
    if (error && typeof error === "object" && (error as { code?: string }).code === "54000") {
      throw new ExpenseStoreError("validation", t("server.expenseApprovalRequired"));
    }
    throw error;
  }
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
