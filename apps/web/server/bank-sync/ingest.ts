import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { serializeMoney } from "@ambial/core/money";
import type { PoolClient } from "pg";
import type { AppCurrency } from "../../lib/currencies";
import type { SerializedStatementRow, StatementProvider } from "../../lib/statement-import";
import type { ParsedStripePayoutBatch } from "../imports/stripe/read-payouts";
import { readCompanyLockDate } from "../period-locks/store";
import { BankSyncError, type NormalizedBankTransaction } from "./types";

export type IngestCounts = {
  importedCount: number;
  duplicateCount: number;
  skippedLockedCount: number;
  /** Latest completed/payout date actually processed (imported or duplicate), excluding skipped locked rows. */
  maxProcessedDate: string | null;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function statementEvidenceHash(row: SerializedStatementRow): string {
  const { rowNumber: _, ...evidence } = row;
  return sha256(JSON.stringify(evidence));
}

function stripeBatchHash(batch: ParsedStripePayoutBatch): string {
  return sha256(
    JSON.stringify({
      payoutId: batch.payoutId,
      payoutDate: batch.payoutDate,
      currency: batch.currency,
      gross: batch.grossSalesMinorUnits.toString(),
      refunds: batch.refundsMinorUnits.toString(),
      fees: batch.feesMinorUnits.toString(),
      net: batch.netMinorUnits.toString(),
      items: batch.items,
    }),
  );
}

/**
 * Ingests normalized bank transactions into `statement_transaction`.
 * Caller MUST already hold `company FOR UPDATE` inside the active transaction.
 * Existing source_ids are treated as immutable duplicates; new rows dated on or before
 * the company lock date are cleanly skipped and counted in `skippedLockedCount`.
 */
export async function ingestBankTransactions(
  client: PoolClient,
  params: {
    companyId: string;
    actorUserId: string;
    provider: StatementProvider;
    accountName: string;
    currency: AppCurrency;
    syncBatchKey: string;
    transactions: readonly NormalizedBankTransaction[];
  },
): Promise<IngestCounts> {
  if (!params.transactions.length) {
    return { importedCount: 0, duplicateCount: 0, skippedLockedCount: 0, maxProcessedDate: null };
  }

  // Deduplicate within the incoming payload itself by externalId and validate currency isolation.
  const uniqueByExternalId = new Map<string, NormalizedBankTransaction>();
  for (const tx of params.transactions) {
    if (tx.amount.currency !== params.currency) {
      throw new BankSyncError(
        "conflict",
        `Synced transaction ${tx.externalId} currency (${tx.amount.currency}) does not match account currency (${params.currency}).`,
      );
    }
    if (tx.balanceAfter && tx.balanceAfter.currency !== params.currency) {
      throw new BankSyncError(
        "conflict",
        `Synced transaction ${tx.externalId} balance currency (${tx.balanceAfter.currency}) does not match account currency (${params.currency}).`,
      );
    }
    if (!uniqueByExternalId.has(tx.externalId)) {
      uniqueByExternalId.set(tx.externalId, tx);
    }
  }
  const unique = [...uniqueByExternalId.values()];
  const intraBatchDuplicates = params.transactions.length - unique.length;

  const existing = await client.query<{ source_id: string }>(
    `SELECT source_id
     FROM statement_transaction
     WHERE company_id = $1
       AND provider = $2
       AND account = $3
       AND currency = $4
       AND source_id = ANY($5::text[])`,
    [
      params.companyId,
      params.provider,
      params.accountName,
      params.currency,
      unique.map((tx) => tx.externalId),
    ],
  );
  const existingIds = new Set(existing.rows.map((row) => row.source_id));
  const lockDate = await readCompanyLockDate(client, params.companyId);

  let duplicateCount = intraBatchDuplicates;
  let skippedLockedCount = 0;
  let maxProcessedDate: string | null = null;

  const openNew: NormalizedBankTransaction[] = [];
  for (const tx of unique) {
    if (existingIds.has(tx.externalId)) {
      duplicateCount++;
      if (!maxProcessedDate || tx.completedDate > maxProcessedDate) {
        maxProcessedDate = tx.completedDate;
      }
      continue;
    }
    if (lockDate && tx.completedDate <= lockDate) {
      skippedLockedCount++;
      continue;
    }
    openNew.push(tx);
    if (!maxProcessedDate || tx.completedDate > maxProcessedDate) {
      maxProcessedDate = tx.completedDate;
    }
  }

  // Assign row_number newest-first so `ORDER BY completed_date, row_number DESC, id`
  // walks chronologically oldest-to-newest (matching Revolut & CSV convention).
  const orderedNewestFirst = [...openNew].sort(
    (a, b) =>
      b.completedDate.localeCompare(a.completedDate) || b.externalId.localeCompare(a.externalId),
  );

  const toInsert = orderedNewestFirst.map((tx, idx) => {
    const rowNumber = idx + 1;
    const serializedAmount = serializeMoney(tx.amount);
    const serializedZero = { currency: tx.amount.currency, minorUnits: "0" };
    const serializedBalance = tx.balanceAfter ? serializeMoney(tx.balanceAfter) : serializedZero;
    const evidence: SerializedStatementRow = {
      rowNumber,
      account: params.accountName,
      transactionId: tx.externalId,
      type: tx.amount.minorUnits < 0n ? "DEBIT" : "CREDIT",
      completedDate: tx.completedDate,
      description: tx.description,
      reference: tx.reference,
      amount: serializedAmount,
      paymentAmount: serializedAmount,
      originalAmount: serializedAmount,
      fee: serializedZero,
      balance: serializedBalance,
      ...(tx.balanceAfter ? {} : { balanceMissing: true }),
      exchangeRate: null,
    };
    return {
      id: randomUUID(),
      account: params.accountName,
      currency: params.currency,
      source_id: tx.externalId,
      completed_date: tx.completedDate,
      row_number: rowNumber,
      evidence,
      evidence_hash: statementEvidenceHash(evidence),
    };
  });

  if (toInsert.length) {
    await client.query(
      `INSERT INTO statement_transaction (
         id, company_id, provider, account, currency, source_id,
         completed_date, row_number, evidence, evidence_hash, source_file_hash, imported_by
       )
       SELECT i.id, $1, $2, i.account, i.currency, i.source_id,
              i.completed_date, i.row_number, i.evidence, i.evidence_hash, $3, $4
       FROM jsonb_to_recordset($5::jsonb) AS i(
         id text, account text, currency text, source_id text,
         completed_date date, row_number integer, evidence jsonb, evidence_hash text
       )`,
      [
        params.companyId,
        params.provider,
        params.syncBatchKey,
        params.actorUserId,
        JSON.stringify(toInsert),
      ],
    );
  }

  return {
    importedCount: toInsert.length,
    duplicateCount,
    skippedLockedCount,
    maxProcessedDate,
  };
}

/**
 * Ingests reconciled Stripe payout batches into `stripe_payout_batch`.
 * Caller MUST already hold `company FOR UPDATE` inside the active transaction.
 */
export async function ingestStripePayoutBatches(
  client: PoolClient,
  params: {
    companyId: string;
    actorUserId: string;
    syncBatchKey: string;
    batches: readonly ParsedStripePayoutBatch[];
  },
): Promise<IngestCounts & { maxDateByCurrency: Map<string, string> }> {
  const maxDateByCurrency = new Map<string, string>();
  if (!params.batches.length) {
    return {
      importedCount: 0,
      duplicateCount: 0,
      skippedLockedCount: 0,
      maxProcessedDate: null,
      maxDateByCurrency,
    };
  }
  const existing = await client.query<{ payout_id: string }>(
    `SELECT payout_id
     FROM stripe_payout_batch
     WHERE company_id = $1 AND payout_id = ANY($2::text[])`,
    [params.companyId, params.batches.map((b) => b.payoutId)],
  );
  const existingIds = new Set(existing.rows.map((r) => r.payout_id));

  let importedCount = 0;
  let duplicateCount = 0;
  let maxProcessedDate: string | null = null;

  for (const batch of params.batches) {
    if (!maxProcessedDate || batch.payoutDate > maxProcessedDate) {
      maxProcessedDate = batch.payoutDate;
    }
    const prevCurrencyMax = maxDateByCurrency.get(batch.currency);
    if (!prevCurrencyMax || batch.payoutDate > prevCurrencyMax) {
      maxDateByCurrency.set(batch.currency, batch.payoutDate);
    }

    if (existingIds.has(batch.payoutId)) {
      duplicateCount++;
      continue;
    }
    existingIds.add(batch.payoutId);
    await client.query(
      `INSERT INTO stripe_payout_batch (
         id, company_id, payout_id, payout_date, currency,
         gross_sales_minor_units, refunds_minor_units, fees_minor_units, net_minor_units,
         transaction_count, items, batch_hash, source_file_hash, imported_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)`,
      [
        randomUUID(),
        params.companyId,
        batch.payoutId,
        batch.payoutDate,
        batch.currency,
        batch.grossSalesMinorUnits.toString(),
        batch.refundsMinorUnits.toString(),
        batch.feesMinorUnits.toString(),
        batch.netMinorUnits.toString(),
        batch.transactionCount,
        JSON.stringify(batch.items),
        stripeBatchHash(batch),
        params.syncBatchKey,
        params.actorUserId,
      ],
    );
    importedCount++;
  }

  return {
    importedCount,
    duplicateCount,
    skippedLockedCount: 0,
    maxProcessedDate,
    maxDateByCurrency,
  };
}
