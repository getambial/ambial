import { t } from "@/i18n/server";
import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { Receipt, ReceiptExtractedMetadata } from "../../lib/receipts";
import { companyReadOnly, companyTransaction } from "../company-transaction";
import { type ReceiptBlobStore, readStoredReceiptBytes, receiptStorageKey } from "./blob-store";
import { extractReceiptMetadata } from "./extract";
import { receiptFile } from "./file";
import { ReceiptError } from "./receipt-error";

type ReceiptRow = {
  id: string;
  file_name: string;
  content_type: string;
  uploaded_at: Date;
  transaction_id: string | null;
  personal_expense_id: string | null;
  extracted_metadata: ReceiptExtractedMetadata | null;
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

export function receiptStore(database: Pool, blobStore: ReceiptBlobStore | null = null) {
  const scoped = companyTransaction(database, unavailable);
  const readOnly = companyReadOnly(database, unavailable);

  async function changePersonalReceiptLink(
    userId: string,
    companyId: string,
    receiptId: string,
    expenseId: string,
    personalExpenseId: string | null,
  ): Promise<void> {
    return scoped(userId, companyId, async (client) => {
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
    async uploadReceipt(userId: string, companyId: string, file: File): Promise<Receipt> {
      const { bytes, contentType, fileName } = await receiptFile(file);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const extracted = await extractReceiptMetadata(bytes, contentType, fileName);
      const extractedJson = extracted ? JSON.stringify(extracted) : null;

      if (blobStore) {
        // Check membership and existing duplicate before writing to external object storage.
        const existing = await readOnly(userId, companyId, async (client) => {
          const found = await client.query<ReceiptRow>(
            `SELECT ${columns} FROM receipt WHERE company_id = $1 AND file_hash = $2`,
            [companyId, hash],
          );
          return found.rows[0] ?? null;
        });
        if (existing) return receipt(existing);

        const storageKey = receiptStorageKey(companyId, hash, blobStore.prefix);
        await blobStore.put(storageKey, bytes, contentType, hash);

        return scoped(userId, companyId, async (client) => {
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

      return scoped(userId, companyId, async (client) => {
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
      return scoped(userId, companyId, async (client) => {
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
        if (transactionId !== null) {
          const transaction = await client.query(
            "SELECT id FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR SHARE",
            [companyId, transactionId],
          );
          if (!transaction.rowCount)
            throw new ReceiptError("validation", t("server.receiptTransactionRequired"));
        }
        await client.query(
          "UPDATE receipt SET transaction_id = $3 WHERE company_id = $1 AND id = $2",
          [companyId, receiptId, transactionId],
        );
        await client.query(
          "INSERT INTO receipt_link_event (id, receipt_id, changed_by, previous_transaction_id, transaction_id) VALUES ($1,$2,$3,$4,$5)",
          [randomUUID(), receiptId, userId, row.transaction_id, transactionId],
        );
      });
    },
  };
}
