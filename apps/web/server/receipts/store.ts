import { t } from "@/i18n/server";
import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { hasCompanyPermission } from "../../lib/company-capabilities";
import { compareCodeUnits } from "../idempotency-key";
import {
  normalizeManualReceiptMetadata,
  type Receipt,
  type ReceiptExtractedMetadata,
  type ReceiptMatchDismissal,
  type ReceiptMetadataUpdateInput,
} from "../../lib/receipts";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { type ReceiptBlobStore, readStoredReceiptBytes, receiptStorageKey } from "./blob-store";
import { extractReceiptMetadata, getReceiptExtractor, type ReceiptExtractor } from "./extract";
import { receiptFile } from "./file";
import { ReceiptError } from "./receipt-error";

export type ReceiptBatchLinkPair = {
  receiptId: string;
  expectedTransactionId: string | null;
  transactionId: string;
};

const MAX_BATCH_LINK_SIZE = 100;

type ReceiptRow = {
  id: string;
  file_name: string;
  content_type: string;
  uploaded_at: Date;
  transaction_id: string | null;
  personal_expense_id: string | null;
  extracted_metadata: ReceiptExtractedMetadata | null;
};

type DismissalRow = {
  receipt_id: string;
  transaction_id: string;
  dismissed_at: Date;
};

const columns =
  "id, file_name, content_type, uploaded_at, transaction_id, personal_expense_id, extracted_metadata";

function receipt(row: ReceiptRow): Receipt {
  return {
    id: row.id,
    fileName: row.file_name,
    contentType: row.content_type,
    uploadedAt: row.uploaded_at.toISOString(),
    transactionId: row.transaction_id,
    personalExpenseId: row.personal_expense_id,
    ...(row.extracted_metadata ? { extracted: row.extracted_metadata } : {}),
  };
}

function unavailable() {
  return new ReceiptError("not-found", t("server.receiptUnavailable"));
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

export function receiptStore(
  database: Pool,
  blobStore: ReceiptBlobStore | null = null,
  extractor: ReceiptExtractor = getReceiptExtractor(),
) {
  const forbidden = () => new ReceiptError("validation", t("server.insufficientPermission"));
  const write = companyWrite(database, unavailable, forbidden);
  const readOnly = companyReadOnly(database, unavailable);

  async function changePersonalReceiptLink(
    userId: string,
    companyId: string,
    receiptId: string,
    expenseId: string,
    personalExpenseId: string | null,
  ): Promise<void> {
    return write(userId, companyId, "bookkeeping.write", async (client) => {
      const expense = await client.query(
        "SELECT id FROM personal_expense WHERE company_id = $1 AND id = $2 FOR UPDATE",
        [companyId, expenseId],
      );
      if (personalExpenseId !== null) {
        const reversal = await client.query(
          "SELECT 1 FROM personal_expense_reversal WHERE company_id = $1 AND expense_id = $2",
          [companyId, expenseId],
        );
        if (reversal.rowCount)
          throw new ReceiptError("conflict", t("personalStore.reversedReceipt"));
      }
      const result = await client.query<{
        transaction_id: string | null;
        personal_expense_id: string | null;
      }>(
        "SELECT transaction_id, personal_expense_id FROM receipt WHERE company_id = $1 AND id = $2 FOR UPDATE",
        [companyId, receiptId],
      );
      const row = result.rows[0];
      if (!row) throw unavailable();
      if (row.transaction_id || (row.personal_expense_id && row.personal_expense_id !== expenseId))
        throw new ReceiptError("conflict", t("server.receiptLinkChanged"));
      if (!expense.rowCount)
        throw new ReceiptError("validation", t("server.receiptPersonalExpenseRequired"));
      if (row.personal_expense_id === personalExpenseId) return;
      await client.query(
        "UPDATE receipt SET personal_expense_id = $3 WHERE company_id = $1 AND id = $2",
        [companyId, receiptId, personalExpenseId],
      );
      await client.query(
        "INSERT INTO receipt_link_event (id, receipt_id, changed_by, previous_personal_expense_id, personal_expense_id) VALUES ($1,$2,$3,$4,$5)",
        [randomUUID(), receiptId, userId, row.personal_expense_id, personalExpenseId],
      );
    });
  }

  return {
    async listReceipts(userId: string, companyId: string): Promise<Receipt[]> {
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<ReceiptRow>(
          `SELECT ${columns} FROM receipt WHERE company_id = $1 ORDER BY uploaded_at DESC, id`,
          [companyId],
        );
        return result.rows.map(receipt);
      });
    },
    async listReceiptMatchDismissals(
      userId: string,
      companyId: string,
    ): Promise<ReceiptMatchDismissal[]> {
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<DismissalRow>(
          `SELECT receipt_id, transaction_id, dismissed_at
           FROM receipt_match_dismissal
           WHERE company_id = $1
           ORDER BY dismissed_at DESC, receipt_id, transaction_id`,
          [companyId],
        );
        return result.rows.map((row) => ({
          receiptId: row.receipt_id,
          transactionId: row.transaction_id,
          dismissedAt: row.dismissed_at.toISOString(),
        }));
      });
    },
    async uploadReceipt(userId: string, companyId: string, file: File): Promise<Receipt> {
      // Verify membership and bookkeeping write permission BEFORE reading bytes or running extraction.
      await readOnly(userId, companyId, async (_client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw forbidden();
        }
      });
      const { bytes, contentType, fileName } = await receiptFile(file);
      const hash = createHash("sha256").update(bytes).digest("hex");

      if (blobStore) {
        // Re-check write permission and existing duplicate before running extraction or object-storage put.
        const existing = await readOnly(userId, companyId, async (client, role) => {
          if (!hasCompanyPermission(role, "bookkeeping.write")) {
            throw forbidden();
          }
          const found = await client.query<ReceiptRow>(
            `SELECT ${columns} FROM receipt WHERE company_id = $1 AND file_hash = $2`,
            [companyId, hash],
          );
          return found.rows[0] ?? null;
        });
        if (existing) return receipt(existing);

        const extracted = await extractReceiptMetadata(bytes, contentType, fileName, extractor);
        const extractedJson = extracted ? JSON.stringify(extracted) : null;
        // Content-addressed key `(companyId, sha256)`: safe to re-upload idempotently if DB commit rejects.
        const storageKey = receiptStorageKey(companyId, hash, blobStore.prefix);
        await blobStore.put(storageKey, bytes, contentType, hash);

        return write(userId, companyId, "bookkeeping.write", async (client) => {
          const inserted = await client.query<ReceiptRow>(
            `INSERT INTO receipt (id, company_id, file_name, content_type, file_hash, file_bytes, storage_key, uploaded_by, extracted_metadata)
             VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8::jsonb)
             ON CONFLICT (company_id, file_hash) DO NOTHING
             RETURNING ${columns}`,
            [
              randomUUID(),
              companyId,
              fileName,
              contentType,
              hash,
              storageKey,
              userId,
              extractedJson,
            ],
          );
          if (inserted.rows[0]) return receipt(inserted.rows[0]);
          const found = await client.query<ReceiptRow>(
            `SELECT ${columns} FROM receipt WHERE company_id = $1 AND file_hash = $2`,
            [companyId, hash],
          );
          const row = found.rows[0];
          if (!row) throw unavailable();
          return receipt(row);
        });
      }

      const extracted = await extractReceiptMetadata(bytes, contentType, fileName, extractor);
      const extractedJson = extracted ? JSON.stringify(extracted) : null;
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const inserted = await client.query<ReceiptRow>(
          `INSERT INTO receipt (id, company_id, file_name, content_type, file_hash, file_bytes, storage_key, uploaded_by, extracted_metadata)
           VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$8::jsonb)
           ON CONFLICT (company_id, file_hash) DO NOTHING
           RETURNING ${columns}`,
          [randomUUID(), companyId, fileName, contentType, hash, bytes, userId, extractedJson],
        );
        if (inserted.rows[0]) return receipt(inserted.rows[0]);
        const existing = await client.query<ReceiptRow>(
          `SELECT ${columns} FROM receipt WHERE company_id = $1 AND file_hash = $2`,
          [companyId, hash],
        );
        const row = existing.rows[0];
        if (!row) throw unavailable();
        return receipt(row);
      });
    },
    async readReceiptFile(
      userId: string,
      companyId: string,
      receiptId: string,
    ): Promise<{ bytes: Buffer; receipt: Receipt }> {
      const row = await readOnly(userId, companyId, async (client) => {
        const result = await client.query<
          ReceiptRow & { file_hash: string; file_bytes: Buffer | null; storage_key: string | null }
        >(
          `SELECT ${columns}, file_hash, file_bytes, storage_key FROM receipt WHERE company_id = $1 AND id = $2`,
          [companyId, receiptId],
        );
        const found = result.rows[0];
        if (!found) throw unavailable();
        return found;
      });
      const bytes = await readStoredReceiptBytes(row, blobStore);
      return { bytes, receipt: receipt(row) };
    },
    attachPersonalReceipt(userId: string, companyId: string, receiptId: string, expenseId: string) {
      return changePersonalReceiptLink(userId, companyId, receiptId, expenseId, expenseId);
    },
    unlinkPersonalReceipt(userId: string, companyId: string, receiptId: string, expenseId: string) {
      return changePersonalReceiptLink(userId, companyId, receiptId, expenseId, null);
    },
    async setReceiptLink(
      userId: string,
      companyId: string,
      receiptId: string,
      expectedTransactionId: string | null,
      transactionId: string | null,
    ): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        // Global lock hierarchy: lock ALL referenced statement_transactions (level 4) — including
        // expectedTransactionId referenced by receipt_link_event.previous_transaction_id on unlink
        // or relink — BEFORE locking receipt (level 7) so unlinking/relinking cannot cycle with
        // director loans + personal expenses.
        const txIdsToLock = [
          ...new Set(
            [expectedTransactionId, transactionId].filter((id): id is string => id !== null),
          ),
        ].sort(compareCodeUnits);
        if (txIdsToLock.length > 0) {
          const lockedTxs = await client.query<{ id: string }>(
            `SELECT id FROM statement_transaction
             WHERE company_id = $1 AND id = ANY($2::text[])
             ORDER BY id
             FOR SHARE`,
            [companyId, txIdsToLock],
          );
          if (transactionId !== null && !lockedTxs.rows.some((r) => r.id === transactionId)) {
            throw new ReceiptError("validation", t("server.receiptTransactionRequired"));
          }
        }
        const result = await client.query<{
          transaction_id: string | null;
          personal_expense_id: string | null;
        }>(
          "SELECT transaction_id, personal_expense_id FROM receipt WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, receiptId],
        );
        const row = result.rows[0];
        if (!row) throw unavailable();
        if (row.personal_expense_id)
          throw new ReceiptError("conflict", t("server.receiptAlreadyPersonalExpense"));
        if (row.transaction_id === transactionId) return;
        if (row.transaction_id !== expectedTransactionId)
          throw new ReceiptError("conflict", t("server.receiptLinkChanged"));
        await client.query(
          "UPDATE receipt SET transaction_id = $3 WHERE company_id = $1 AND id = $2",
          [companyId, receiptId, transactionId],
        );
        await client.query(
          "INSERT INTO receipt_link_event (id, receipt_id, changed_by, previous_transaction_id, transaction_id) VALUES ($1,$2,$3,$4,$5)",
          [randomUUID(), receiptId, userId, row.transaction_id, transactionId],
        );
        if (transactionId !== null) {
          await client.query(
            "DELETE FROM receipt_match_dismissal WHERE company_id = $1 AND receipt_id = $2 AND transaction_id = $3",
            [companyId, receiptId, transactionId],
          );
        }
      });
    },
    async linkReceiptBatch(
      userId: string,
      companyId: string,
      pairs: readonly ReceiptBatchLinkPair[],
    ): Promise<{ linkedCount: number }> {
      if (!Array.isArray(pairs) || pairs.length === 0) {
        throw new ReceiptError("validation", t("server.receiptBatchEmpty"));
      }
      if (pairs.length > MAX_BATCH_LINK_SIZE) {
        throw new ReceiptError("validation", t("server.receiptBatchTooLarge"));
      }

      const seenReceipts = new Set<string>();
      const seenTransactions = new Set<string>();
      for (const pair of pairs) {
        if (!pair || typeof pair !== "object" || Array.isArray(pair)) {
          throw new ReceiptError("validation", t("server.receiptLinkSelectionRequired"));
        }
        if (!validId(pair.receiptId) || !validId(pair.transactionId)) {
          throw new ReceiptError("validation", t("server.receiptLinkSelectionRequired"));
        }
        if (pair.expectedTransactionId !== null && !validId(pair.expectedTransactionId)) {
          throw new ReceiptError("validation", t("server.receiptLinkSelectionRequired"));
        }
        if (seenReceipts.has(pair.receiptId) || seenTransactions.has(pair.transactionId)) {
          throw new ReceiptError("validation", t("server.receiptBatchDuplicate"));
        }
        seenReceipts.add(pair.receiptId);
        seenTransactions.add(pair.transactionId);
      }

      // Deterministic sorted lock ordering prevents deadlocks across concurrent batch requests.
      const sortedPairs = [...pairs].sort((a, b) => compareCodeUnits(a.receiptId, b.receiptId));
      const receiptIds = sortedPairs.map((pair) => pair.receiptId);
      const targetTransactionIds = [...seenTransactions].sort(compareCodeUnits);
      const allTransactionIds = [
        ...new Set([
          ...targetTransactionIds,
          ...sortedPairs
            .map((pair) => pair.expectedTransactionId)
            .filter((id): id is string => id !== null),
        ]),
      ].sort(compareCodeUnits);

      return write(userId, companyId, "bookkeeping.write", async (client) => {
        // Global lock hierarchy: lock ALL referenced statement_transactions (level 4) BEFORE receipt (level 7).
        const lockedTxs = await client.query<{ id: string }>(
          `SELECT id
           FROM statement_transaction
           WHERE company_id = $1 AND id = ANY($2::text[])
           ORDER BY id
           FOR SHARE`,
          [companyId, allTransactionIds],
        );
        const lockedTxSet = new Set(lockedTxs.rows.map((row) => row.id));
        if (targetTransactionIds.some((id) => !lockedTxSet.has(id))) {
          throw new ReceiptError("validation", t("server.receiptTransactionRequired"));
        }

        const lockedReceipts = await client.query<{
          id: string;
          transaction_id: string | null;
          personal_expense_id: string | null;
        }>(
          `SELECT id, transaction_id, personal_expense_id
           FROM receipt
           WHERE company_id = $1 AND id = ANY($2::text[])
           ORDER BY id
           FOR UPDATE`,
          [companyId, receiptIds],
        );
        if (lockedReceipts.rows.length !== sortedPairs.length) {
          throw unavailable();
        }

        const receiptById = new Map(lockedReceipts.rows.map((row) => [row.id, row]));
        let linkedCount = 0;

        for (const pair of sortedPairs) {
          const row = receiptById.get(pair.receiptId);
          if (!row) throw unavailable();
          if (row.personal_expense_id) {
            throw new ReceiptError("conflict", t("server.receiptAlreadyPersonalExpense"));
          }
          if (row.transaction_id === pair.transactionId) {
            continue;
          }
          if (row.transaction_id !== pair.expectedTransactionId) {
            throw new ReceiptError("conflict", t("server.receiptLinkChanged"));
          }

          await client.query(
            "UPDATE receipt SET transaction_id = $3 WHERE company_id = $1 AND id = $2",
            [companyId, pair.receiptId, pair.transactionId],
          );
          await client.query(
            "INSERT INTO receipt_link_event (id, receipt_id, changed_by, previous_transaction_id, transaction_id) VALUES ($1,$2,$3,$4,$5)",
            [randomUUID(), pair.receiptId, userId, row.transaction_id, pair.transactionId],
          );
          await client.query(
            "DELETE FROM receipt_match_dismissal WHERE company_id = $1 AND receipt_id = $2 AND transaction_id = $3",
            [companyId, pair.receiptId, pair.transactionId],
          );
          linkedCount += 1;
        }

        return { linkedCount };
      });
    },
    async dismissReceiptMatch(
      userId: string,
      companyId: string,
      receiptId: string,
      transactionId: string,
    ): Promise<void> {
      if (!validId(receiptId) || !validId(transactionId)) {
        throw new ReceiptError("validation", t("server.receiptLinkSelectionRequired"));
      }
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        // Global lock hierarchy: lock statement_transaction (level 4) BEFORE receipt (level 7).
        const foundTx = await client.query(
          "SELECT id FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR SHARE",
          [companyId, transactionId],
        );
        if (!foundTx.rowCount) {
          throw new ReceiptError("validation", t("server.receiptTransactionRequired"));
        }
        const foundReceipt = await client.query(
          "SELECT id FROM receipt WHERE company_id = $1 AND id = $2 FOR SHARE",
          [companyId, receiptId],
        );
        if (!foundReceipt.rowCount) throw unavailable();
        await client.query(
          `INSERT INTO receipt_match_dismissal (company_id, receipt_id, transaction_id, dismissed_by)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (company_id, receipt_id, transaction_id) DO NOTHING`,
          [companyId, receiptId, transactionId, userId],
        );
      });
    },
    async updateReceiptMetadata(
      userId: string,
      companyId: string,
      receiptId: string,
      input: ReceiptMetadataUpdateInput,
    ): Promise<Receipt> {
      if (!validId(receiptId)) throw unavailable();
      let normalized: ReceiptExtractedMetadata | null;
      try {
        normalized = normalizeManualReceiptMetadata(input);
      } catch (error) {
        throw new ReceiptError(
          "validation",
          error instanceof Error ? error.message : t("server.receiptMetadataInvalid"),
        );
      }

      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const updated = await client.query<ReceiptRow>(
          `UPDATE receipt
           SET extracted_metadata = $3::jsonb
           WHERE company_id = $1 AND id = $2
           RETURNING ${columns}`,
          [companyId, receiptId, normalized ? JSON.stringify(normalized) : null],
        );
        const row = updated.rows[0];
        if (!row) throw unavailable();
        // Reset previous dismissals for this receipt since its matching fields changed.
        await client.query(
          "DELETE FROM receipt_match_dismissal WHERE company_id = $1 AND receipt_id = $2",
          [companyId, receiptId],
        );
        return receipt(row);
      });
    },
    async rescanReceiptMetadata(
      userId: string,
      companyId: string,
      receiptId: string,
    ): Promise<Receipt> {
      if (!validId(receiptId)) throw unavailable();
      await readOnly(userId, companyId, async (_client, role) => {
        if (!hasCompanyPermission(role, "bookkeeping.write")) {
          throw forbidden();
        }
      });
      const { bytes, receipt: existing } = await this.readReceiptFile(userId, companyId, receiptId);
      const extracted = await extractReceiptMetadata(
        bytes,
        existing.contentType,
        existing.fileName,
        extractor,
      );
      if (!extracted) {
        return existing;
      }
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const current = await client.query<ReceiptRow>(
          `SELECT ${columns} FROM receipt WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [companyId, receiptId],
        );
        const row = current.rows[0];
        if (!row) throw unavailable();
        // If a concurrent manual edit landed while extraction was running, do not overwrite it.
        if (
          row.extracted_metadata?.source === "manual" &&
          existing.extracted?.source !== "manual"
        ) {
          return receipt(row);
        }
        const updated = await client.query<ReceiptRow>(
          `UPDATE receipt
           SET extracted_metadata = $3::jsonb
           WHERE company_id = $1 AND id = $2
           RETURNING ${columns}`,
          [companyId, receiptId, JSON.stringify(extracted)],
        );
        const updatedRow = updated.rows[0];
        if (!updatedRow) throw unavailable();
        await client.query(
          "DELETE FROM receipt_match_dismissal WHERE company_id = $1 AND receipt_id = $2",
          [companyId, receiptId],
        );
        return receipt(updatedRow);
      });
    },
  };
}
