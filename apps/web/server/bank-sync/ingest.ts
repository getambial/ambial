import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { type Currency, serializeMoney } from "@ambial/core/money";
import type { PoolClient } from "pg";
import type { SerializedStatementRow, StatementProvider } from "../../lib/statement-import";
import {
  canonicalStripeBatchHash,
  type ParsedStripePayoutBatch,
} from "../imports/stripe/read-payouts";
import { applyAutoApproveBankRules } from "../bank-rules/store";
import { type CompanyRole, parsePersistedCompanyRole } from "../../lib/company-capabilities";
import { readCompanyLockDate } from "../period-locks/store";
import { ensureWalletSource } from "../wallets/store";
import { BankSyncError, type NormalizedBankTransaction } from "./types";

export type IngestCounts = {
  importedCount: number;
  duplicateCount: number;
  skippedLockedCount: number;
  autoApprovedCount?: number;
  /** Latest completed/payout date actually processed (imported or duplicate), excluding skipped locked rows. */
  maxProcessedDate: string | null;
  /** Earliest completed/payout date skipped due to company lock date so cursors never lose locked history. */
  earliestSkippedLockedDate: string | null;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function statementEvidenceHash(row: SerializedStatementRow): string {
  const { rowNumber: _, ...evidence } = row;
  return sha256(JSON.stringify(evidence));
}

function stripeBatchHash(batch: ParsedStripePayoutBatch): string {
  return canonicalStripeBatchHash(batch);
}

/**
 * Computes a positive 32-bit `row_number` so `ORDER BY completed_date, row_number DESC, id`
 * walks chronologically oldest-to-newest across both single-batch and multi-batch same-day syncs.
 * Later UTC timestamps receive smaller `row_number` values (newest-first convention).
 */
function rowNumberForSyncedTransaction(
  tx: NormalizedBankTransaction,
  tieRankNewestFirst: number,
): number {
  const MAX_MS_PER_DAY = 86_400_000;
  if (tx.bookedAt) {
    const parsed = Date.parse(tx.bookedAt);
    if (Number.isFinite(parsed)) {
      const date = new Date(parsed);
      const msOfDay =
        ((date.getUTCHours() * 60 + date.getUTCMinutes()) * 60 + date.getUTCSeconds()) * 1000 +
        date.getUTCMilliseconds();
      const clampedMs = Math.max(0, Math.min(MAX_MS_PER_DAY - 1, msOfDay));
      const base = (MAX_MS_PER_DAY - clampedMs) * 10;
      return Math.max(1, base + Math.min(9, tieRankNewestFirst));
    }
  }
  // Fallback when provider gives only a calendar date without time precision.
  return Math.max(1, tieRankNewestFirst + 1);
}

function buildStatementEvidence(
  tx: NormalizedBankTransaction,
  accountName: string,
  rowNumber: number,
): SerializedStatementRow {
  const serializedAmount = serializeMoney(tx.amount);
  const serializedZero = { currency: tx.amount.currency, minorUnits: "0" };
  const serializedBalance = tx.balanceAfter ? serializeMoney(tx.balanceAfter) : serializedZero;
  return {
    rowNumber,
    account: accountName,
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
}

/**
 * Ingests normalized bank transactions into `statement_transaction`.
 * Caller MUST already hold `company FOR UPDATE` inside the active transaction.
 * Existing source_ids must match stored `evidence_hash` (otherwise a conflict is raised);
 * new rows dated on or before the company lock date are cleanly skipped and reported in
 * `skippedLockedCount` and `earliestSkippedLockedDate`.
 */
export async function ingestBankTransactions(
  client: PoolClient,
  params: {
    companyId: string;
    actorUserId: string;
    actorRole?: CompanyRole;
    provider: StatementProvider;
    accountName: string;
    currency: Currency;
    syncBatchKey: string;
    importedAt: Date;
    transactions: readonly NormalizedBankTransaction[];
    /**
     * When set for a fully-covered window (e.g. Enable Banking overlap sync), detects previously
     * imported rows in `[fromDate, toDate]` whose provider reference disappeared while a new row
     * with the same signed amount appeared nearby, preventing silent duplication on reference re-generation.
     */
    reconcileCoverageWindow?: { fromDate: string; toDate: string } | null;
    syncedProviders?: readonly string[];
  },
): Promise<IngestCounts> {
  if (!params.transactions.length) {
    return {
      importedCount: 0,
      duplicateCount: 0,
      skippedLockedCount: 0,
      maxProcessedDate: null,
      earliestSkippedLockedDate: null,
    };
  }

  // Deduplicate within the incoming payload by externalId, enforcing currency isolation and evidence equality.
  const uniqueByExternalId = new Map<
    string,
    { tx: NormalizedBankTransaction; evidenceHash: string }
  >();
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
    const evidenceHash = statementEvidenceHash(buildStatementEvidence(tx, params.accountName, 1));
    const prev = uniqueByExternalId.get(tx.externalId);
    if (prev) {
      if (prev.evidenceHash !== evidenceHash) {
        throw new BankSyncError(
          "conflict",
          `Synced transaction ${tx.externalId} appeared multiple times with conflicting financial details.`,
        );
      }
      continue;
    }
    uniqueByExternalId.set(tx.externalId, { tx, evidenceHash });
  }
  const unique = [...uniqueByExternalId.values()];
  const intraBatchDuplicates = params.transactions.length - unique.length;

  const existing = await client.query<{ source_id: string; evidence_hash: string }>(
    `SELECT source_id, evidence_hash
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
      unique.map((entry) => entry.tx.externalId),
    ],
  );
  const existingHashes = new Map(existing.rows.map((row) => [row.source_id, row.evidence_hash]));
  const lockDate = await readCompanyLockDate(client, params.companyId);

  let duplicateCount = intraBatchDuplicates;
  let skippedLockedCount = 0;
  let maxProcessedDate: string | null = null;
  let earliestSkippedLockedDate: string | null = null;

  const openNew: { tx: NormalizedBankTransaction; evidenceHash: string }[] = [];
  for (const entry of unique) {
    const { tx, evidenceHash } = entry;
    const storedHash = existingHashes.get(tx.externalId);
    if (storedHash !== undefined) {
      if (storedHash !== evidenceHash) {
        throw new BankSyncError(
          "conflict",
          `Synced transaction ${tx.externalId} (${tx.completedDate}) differs from previously imported evidence and requires manual reconciliation.`,
        );
      }
      duplicateCount++;
      if (!maxProcessedDate || tx.completedDate > maxProcessedDate) {
        maxProcessedDate = tx.completedDate;
      }
      continue;
    }
    if (lockDate && tx.completedDate <= lockDate) {
      skippedLockedCount++;
      if (!earliestSkippedLockedDate || tx.completedDate < earliestSkippedLockedDate) {
        earliestSkippedLockedDate = tx.completedDate;
      }
      continue;
    }
    openNew.push(entry);
    if (!maxProcessedDate || tx.completedDate > maxProcessedDate) {
      maxProcessedDate = tx.completedDate;
    }
  }

  // Detect provider reference re-generation / booking-date correction within the covered overlap
  // window (and ±3-day boundary crossings with matching non-empty references):
  // - Inside [fromDate, toDate]: if an existing stored row disappeared from this full-window fetch
  //   AND a new row has the exact same signed minor-unit amount within 3 calendar days, abort for
  //   manual reconciliation instead of silently duplicating money.
  // - Just outside [fromDate, toDate] (±3 days): if an existing stored row has the same signed
  //   minor-unit amount AND identical non-empty reference (catching booking-date shifts across the
  //   window edge without false-positiving on consecutive-day identical purchases).
  if (params.reconcileCoverageWindow && openNew.length > 0) {
    const coverage = params.reconcileCoverageWindow;
    const incomingIds = new Set(unique.map((entry) => entry.tx.externalId));
    const padDate = (iso: string, delta: number) => {
      const d = new Date(`${iso}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + delta);
      return d.toISOString().slice(0, 10);
    };
    const searchFrom = padDate(coverage.fromDate, -3);
    const searchTo = padDate(coverage.toDate, 3);
    const storedNearby = await client.query<{
      source_id: string;
      completed_date: string;
      amount_minor: string;
      reference: string | null;
    }>(
      `SELECT source_id, completed_date::text,
              evidence->'amount'->>'minorUnits' AS amount_minor,
              evidence->>'reference' AS reference
       FROM statement_transaction
       WHERE company_id = $1
         AND provider = $2
         AND account = $3
         AND currency = $4
         AND completed_date BETWEEN $5::date AND $6::date`,
      [
        params.companyId,
        params.provider,
        params.accountName,
        params.currency,
        searchFrom,
        searchTo,
      ],
    );
    const missingInCoverage = storedNearby.rows.filter(
      (row) =>
        row.completed_date >= coverage.fromDate &&
        row.completed_date <= coverage.toDate &&
        !incomingIds.has(row.source_id),
    );
    const boundaryExisting = storedNearby.rows.filter(
      (row) =>
        (row.completed_date < coverage.fromDate || row.completed_date > coverage.toDate) &&
        !incomingIds.has(row.source_id) &&
        Boolean(row.reference?.trim()),
    );
    for (const { tx } of openNew) {
      const txMinor = tx.amount.minorUnits.toString();
      const txDayMs = Date.parse(`${tx.completedDate}T00:00:00Z`);
      const possibleReplacement = missingInCoverage.find((missing) => {
        if (missing.amount_minor !== txMinor) return false;
        const missingMs = Date.parse(`${missing.completed_date}T00:00:00Z`);
        return Math.abs(txDayMs - missingMs) <= 3 * 86_400_000;
      });
      if (possibleReplacement) {
        throw new BankSyncError(
          "conflict",
          `Synced transaction on ${tx.completedDate} matches a previously imported entry (${possibleReplacement.completed_date}) whose bank reference changed and requires manual reconciliation.`,
        );
      }
      const txRef = tx.reference.trim();
      if (txRef) {
        const boundaryMatch = boundaryExisting.find((existingRow) => {
          if (existingRow.amount_minor !== txMinor) return false;
          if ((existingRow.reference?.trim() ?? "") !== txRef) return false;
          const existingMs = Date.parse(`${existingRow.completed_date}T00:00:00Z`);
          return Math.abs(txDayMs - existingMs) <= 3 * 86_400_000;
        });
        if (boundaryMatch) {
          throw new BankSyncError(
            "conflict",
            `Synced transaction on ${tx.completedDate} matches a previously imported entry (${boundaryMatch.completed_date}) whose booking date or bank reference changed and requires manual reconciliation.`,
          );
        }
      }
    }
  }

  // Sort newest-first using authoritative provider settlement/booking timestamp when available.
  const orderedNewestFirst = [...openNew].sort(
    (a, b) =>
      b.tx.completedDate.localeCompare(a.tx.completedDate) ||
      (b.tx.bookedAt ?? "").localeCompare(a.tx.bookedAt ?? "") ||
      b.tx.externalId.localeCompare(a.tx.externalId),
  );

  // Track ties sharing the exact same (completedDate, bookedAt) so each row gets a deterministic rank.
  const tieCounters = new Map<string, number>();
  const toInsert = orderedNewestFirst.map(({ tx, evidenceHash }) => {
    const tieKey = `${tx.completedDate}\0${tx.bookedAt ?? ""}`;
    const tieRank = tieCounters.get(tieKey) ?? 0;
    tieCounters.set(tieKey, tieRank + 1);
    const rowNumber = rowNumberForSyncedTransaction(tx, tieRank);
    const evidence = buildStatementEvidence(tx, params.accountName, rowNumber);
    return {
      id: randomUUID(),
      account: params.accountName,
      currency: params.currency,
      source_id: tx.externalId,
      completed_date: tx.completedDate,
      row_number: rowNumber,
      evidence,
      evidence_hash: evidenceHash,
    };
  });

  let autoApprovedCount = 0;
  if (toInsert.length) {
    const walletId = await ensureWalletSource(client, params.companyId, {
      provider: params.provider,
      accountName: params.accountName,
      currency: params.currency,
    });
    const insertDates = toInsert.map((item) => item.completed_date).sort();
    const incomingMin = insertDates[0] ?? "";
    const incomingMax = insertDates.at(-1) ?? "";
    const ownRangeRes = await client.query<{ min_date: string | null; max_date: string | null }>(
      `SELECT min(completed_date)::text AS min_date, max(completed_date)::text AS max_date
       FROM statement_transaction
       WHERE company_id = $1 AND provider = $2 AND account = $3 AND currency = $4`,
      [params.companyId, params.provider, params.accountName, params.currency],
    );
    const ownMin = ownRangeRes.rows[0]?.min_date;
    const ownMax = ownRangeRes.rows[0]?.max_date;
    const minNewDate = ownMin && ownMin < incomingMin ? ownMin : incomingMin;
    const maxNewDate = ownMax && ownMax > incomingMax ? ownMax : incomingMax;
    const overlapRes = await client.query<{ min_date: string; max_date: string }>(
      `SELECT min(t.completed_date)::text AS min_date, max(t.completed_date)::text AS max_date
       FROM statement_transaction t
       JOIN wallet_source ws
         ON ws.company_id = t.company_id
        AND ws.provider = t.provider
        AND ws.account_name = t.account
        AND ws.currency = t.currency
       WHERE t.company_id = $1
         AND ws.wallet_id = $2
         AND NOT (t.provider = $3 AND t.account = $4 AND t.currency = $5)
       GROUP BY t.provider, t.account, t.currency
       HAVING min(t.completed_date) <= $7::date AND $6::date <= max(t.completed_date)
       LIMIT 1`,
      [
        params.companyId,
        walletId,
        params.provider,
        params.accountName,
        params.currency,
        minNewDate,
        maxNewDate,
      ],
    );
    const siblingOverlap = overlapRes.rows[0];
    if (siblingOverlap) {
      throw new BankSyncError(
        "conflict",
        `Synced transactions (${minNewDate} to ${maxNewDate}) overlap another source linked to this wallet (${siblingOverlap.min_date} to ${siblingOverlap.max_date}).`,
      );
    }

    await client.query(
      `INSERT INTO statement_transaction (
         id, company_id, provider, account, currency, source_id,
         completed_date, row_number, evidence, evidence_hash, source_file_hash, imported_by, imported_at
       )
       SELECT i.id, $1, $2, i.account, i.currency, i.source_id,
              i.completed_date, i.row_number, i.evidence, i.evidence_hash, $3, $4, $5
       FROM jsonb_to_recordset($6::jsonb) AS i(
         id text, account text, currency text, source_id text,
         completed_date date, row_number integer, evidence jsonb, evidence_hash text
       )`,
      [
        params.companyId,
        params.provider,
        params.syncBatchKey,
        params.actorUserId,
        params.importedAt,
        JSON.stringify(toInsert),
      ],
    );
    let actorRole = params.actorRole;
    if (!actorRole) {
      const memberRoleRes = await client.query<{ role: string }>(
        "SELECT role FROM company_member WHERE company_id = $1 AND user_id = $2",
        [params.companyId, params.actorUserId],
      );
      actorRole = parsePersistedCompanyRole(memberRoleRes.rows[0]?.role);
    }
    autoApprovedCount = await applyAutoApproveBankRules(client, {
      companyId: params.companyId,
      userId: params.actorUserId,
      role: actorRole,
      provider: params.provider,
      insertedTransactions: toInsert,
      syncedProviders: params.syncedProviders,
    });
  }

  return {
    importedCount: toInsert.length,
    duplicateCount,
    skippedLockedCount,
    ...(autoApprovedCount > 0 ? { autoApprovedCount } : {}),
    maxProcessedDate,
    earliestSkippedLockedDate,
  };
}

/**
 * Ingests reconciled Stripe payout batches into `stripe_payout_batch`.
 * Caller MUST already hold `company FOR UPDATE` inside the active transaction.
 * Enforces evidence hash equality on existing payout IDs and skips new payouts
 * dated on or before the company lock date.
 */
export async function ingestStripePayoutBatches(
  client: PoolClient,
  params: {
    companyId: string;
    actorUserId: string;
    syncBatchKey: string;
    batches: readonly ParsedStripePayoutBatch[];
  },
): Promise<
  IngestCounts & {
    maxDateByCurrency: Map<string, string>;
    earliestLockedByCurrency: Map<string, string>;
  }
> {
  const maxDateByCurrency = new Map<string, string>();
  const earliestLockedByCurrency = new Map<string, string>();
  if (!params.batches.length) {
    return {
      importedCount: 0,
      duplicateCount: 0,
      skippedLockedCount: 0,
      maxProcessedDate: null,
      earliestSkippedLockedDate: null,
      maxDateByCurrency,
      earliestLockedByCurrency,
    };
  }

  // Validate intra-batch duplicate payoutIds have identical canonical hashes.
  const uniqueByPayoutId = new Map<string, { batch: ParsedStripePayoutBatch; batchHash: string }>();
  for (const batch of params.batches) {
    const batchHash = stripeBatchHash(batch);
    const prev = uniqueByPayoutId.get(batch.payoutId);
    if (prev) {
      if (prev.batchHash !== batchHash) {
        throw new BankSyncError(
          "conflict",
          `Synced Stripe payout ${batch.payoutId} appeared multiple times with conflicting amounts or items.`,
        );
      }
      continue;
    }
    uniqueByPayoutId.set(batch.payoutId, { batch, batchHash });
  }
  const unique = [...uniqueByPayoutId.values()];
  const intraBatchDuplicates = params.batches.length - unique.length;

  const existing = await client.query<{
    payout_id: string;
    payout_date: string;
    currency: Currency;
    gross_sales_minor_units: string;
    refunds_minor_units: string;
    fees_minor_units: string;
    net_minor_units: string;
    items: ParsedStripePayoutBatch["items"];
    batch_hash: string;
  }>(
    `SELECT payout_id, payout_date::text, currency,
            gross_sales_minor_units::text, refunds_minor_units::text,
            fees_minor_units::text, net_minor_units::text, items, batch_hash
     FROM stripe_payout_batch
     WHERE company_id = $1 AND payout_id = ANY($2::text[])`,
    [params.companyId, unique.map((u) => u.batch.payoutId)],
  );
  const existingHashes = new Map<string, string>();
  for (const r of existing.rows) {
    // Recompute canonical hash for legacy rows stored prior to order-independent hashing so unchanged
    // pre-existing imports remain valid duplicates while genuine financial changes still raise conflict.
    const canonicalStored = stripeBatchHash({
      payoutId: r.payout_id,
      payoutDate: r.payout_date,
      currency: r.currency,
      grossSalesMinorUnits: BigInt(r.gross_sales_minor_units),
      refundsMinorUnits: BigInt(r.refunds_minor_units),
      feesMinorUnits: BigInt(r.fees_minor_units),
      netMinorUnits: BigInt(r.net_minor_units),
      transactionCount: r.items.length,
      items: r.items,
    });
    existingHashes.set(r.payout_id, canonicalStored);
  }
  const lockDate = await readCompanyLockDate(client, params.companyId);

  let importedCount = 0;
  let duplicateCount = intraBatchDuplicates;
  let skippedLockedCount = 0;
  let maxProcessedDate: string | null = null;
  let earliestSkippedLockedDate: string | null = null;

  for (const { batch, batchHash } of unique) {
    const storedHash = existingHashes.get(batch.payoutId);
    if (storedHash !== undefined) {
      if (storedHash !== batchHash) {
        throw new BankSyncError(
          "conflict",
          `Synced Stripe payout ${batch.payoutId} (${batch.payoutDate}) differs from previously imported evidence and requires manual reconciliation.`,
        );
      }
      duplicateCount++;
      if (!maxProcessedDate || batch.payoutDate > maxProcessedDate) {
        maxProcessedDate = batch.payoutDate;
      }
      const prevCurrencyMax = maxDateByCurrency.get(batch.currency);
      if (!prevCurrencyMax || batch.payoutDate > prevCurrencyMax) {
        maxDateByCurrency.set(batch.currency, batch.payoutDate);
      }
      continue;
    }

    if (lockDate && batch.payoutDate <= lockDate) {
      skippedLockedCount++;
      if (!earliestSkippedLockedDate || batch.payoutDate < earliestSkippedLockedDate) {
        earliestSkippedLockedDate = batch.payoutDate;
      }
      const prevCurrencyLocked = earliestLockedByCurrency.get(batch.currency);
      if (!prevCurrencyLocked || batch.payoutDate < prevCurrencyLocked) {
        earliestLockedByCurrency.set(batch.currency, batch.payoutDate);
      }
      continue;
    }

    existingHashes.set(batch.payoutId, batchHash);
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
        batchHash,
        params.syncBatchKey,
        params.actorUserId,
      ],
    );
    importedCount++;
    if (!maxProcessedDate || batch.payoutDate > maxProcessedDate) {
      maxProcessedDate = batch.payoutDate;
    }
    const prevCurrencyMax = maxDateByCurrency.get(batch.currency);
    if (!prevCurrencyMax || batch.payoutDate > prevCurrencyMax) {
      maxDateByCurrency.set(batch.currency, batch.payoutDate);
    }
  }

  return {
    importedCount,
    duplicateCount,
    skippedLockedCount,
    maxProcessedDate,
    earliestSkippedLockedDate,
    maxDateByCurrency,
    earliestLockedByCurrency,
  };
}
