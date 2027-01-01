import "server-only";

import type { PoolClient } from "pg";
import { ECMA_TRIM_CHARS } from "../idempotency-key";

export type BatchApprovalClaimResult = "claimed" | "replay" | "conflict" | "invalid";

/**
 * Serializes and claims a durable receipt in `statement_expense_batch_approval` across both manual
 * expense batches and bank-rule batches. Uses a Level-2 canonical advisory lock before company
 * lock-date reads so whitespace-equivalent retries cannot double-book or reactivate reversed
 * expenses, while preserving exact historical pre-upgrade key identities:
 * - `"raw"` (manual batches) gives exact-match precedence to `rawApprovalId`.
 * - `"canonical"` (bank-rule batches) gives exact-match precedence to the trimmed canonical key
 *   that bank-rule batches always persisted, so a coexisting pre-upgrade padded manual receipt
 *   never masks a valid bank-rule retry, while a lone padded manual receipt still conflicts.
 */
export async function claimBatchExpenseApproval(
  client: PoolClient,
  companyId: string,
  userId: string,
  rawApprovalId: string,
  confirmation: string,
  exactMatchMode: "raw" | "canonical",
): Promise<BatchApprovalClaimResult> {
  const canonicalApprovalId = rawApprovalId.trim();
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(["batch-expense", companyId, userId, canonicalApprovalId]),
  ]);
  const existingReceipts = await client.query<{ approval_id: string; matches: boolean }>(
    `SELECT approval_id, confirmation = $5::jsonb AS matches
     FROM statement_expense_batch_approval
     WHERE company_id = $1 AND approved_by = $2
       AND (approval_id = $3 OR btrim(approval_id, $6) = $4)`,
    [companyId, userId, rawApprovalId, canonicalApprovalId, confirmation, ECMA_TRIM_CHARS],
  );
  if (existingReceipts.rows.length > 0) {
    const preferredKey = exactMatchMode === "canonical" ? canonicalApprovalId : rawApprovalId;
    const exact = existingReceipts.rows.find((row) => row.approval_id === preferredKey);
    const matched =
      exact ?? (existingReceipts.rows.length === 1 ? existingReceipts.rows[0] : undefined);
    return matched?.matches ? "replay" : "conflict";
  }
  try {
    const receipt = await client.query(
      `INSERT INTO statement_expense_batch_approval (company_id, approved_by, approval_id, confirmation)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING approval_id`,
      [companyId, userId, canonicalApprovalId, confirmation],
    );
    return receipt.rowCount ? "claimed" : "conflict";
  } catch (error) {
    if (error && typeof error === "object" && (error as { code?: string }).code === "54000") {
      return "invalid";
    }
    throw error;
  }
}
