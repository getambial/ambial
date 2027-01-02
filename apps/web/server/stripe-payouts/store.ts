import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { type Currency, deserializeMoney } from "@ambial/core/money";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import type { SerializedStatementRow } from "../../lib/statement-import";
import {
  MAX_STRIPE_CSV_BYTES,
  type MatchStripePayoutInput,
  type PreviewStripePayoutBatch,
  type ReverseStripePayoutMatchInput,
  type StripePayoutBatchSummary,
  type StripePayoutCandidate,
  type StripePayoutImportResult,
  type StripePayoutPreview,
} from "../../lib/stripe-payouts";
import { MAX_REVERSAL_REASON_LENGTH } from "../../lib/treatments";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { findActiveClassification } from "../imports/classification-guard";
import { isStatementPayment } from "../imports/statement-payment";
import { isIncomingCreditMovement } from "../imports/statement-treatment";
import {
  canonicalStripeBatchHash,
  type ParsedStripePayoutBatch,
  readStripePayoutReconciliation,
} from "../imports/stripe/read-payouts";

import { StoreError } from "@/server/store-error";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";

export class StripePayoutError extends StoreError {}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function batchHash(batch: ParsedStripePayoutBatch) {
  return canonicalStripeBatchHash(batch);
}

function parseInput(input: string): ParsedStripePayoutBatch[] {
  if (typeof input !== "string" || Buffer.byteLength(input, "utf8") > MAX_STRIPE_CSV_BYTES) {
    throw new StripePayoutError("validation", t("server.stripeCsvTooLarge"));
  }
  try {
    return readStripePayoutReconciliation(input);
  } catch (error) {
    throw new StripePayoutError(
      "validation",
      error instanceof Error ? error.message : t("server.stripeCsvMalformed"),
    );
  }
}

function toPreviewBatch(
  batch: ParsedStripePayoutBatch,
  status: "new" | "duplicate",
): PreviewStripePayoutBatch {
  return {
    payoutId: batch.payoutId,
    payoutDate: batch.payoutDate,
    currency: batch.currency,
    grossSales: { currency: batch.currency, minorUnits: batch.grossSalesMinorUnits.toString() },
    refunds: { currency: batch.currency, minorUnits: batch.refundsMinorUnits.toString() },
    fees: { currency: batch.currency, minorUnits: batch.feesMinorUnits.toString() },
    net: { currency: batch.currency, minorUnits: batch.netMinorUnits.toString() },
    transactionCount: batch.transactionCount,
    items: batch.items,
    status,
  };
}

function isPayoutDepositEligible(
  provider: string,
  row: SerializedStatementRow,
  syncedProviders?: readonly string[],
): boolean {
  return (
    isStatementPayment(provider, row.type, row.amount, syncedProviders) ||
    isIncomingCreditMovement(provider, row, syncedProviders)
  );
}

export function stripePayoutStore(database: Pool, connectorRegistry?: BankConnectorRegistryMap) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  const unavailable = () => new StripePayoutError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new StripePayoutError("validation", t("server.insufficientPermission"));
  const readOnly = companyReadOnly(database, unavailable);
  const write = companyWrite(database, unavailable, forbidden);

  async function classify(
    client: PoolClient,
    companyId: string,
    batches: ParsedStripePayoutBatch[],
  ): Promise<PreviewStripePayoutBatch[]> {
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
      [companyId, batches.map((b) => b.payoutId)],
    );
    const seen = new Map(existing.rows.map((r) => [r.payout_id, r]));
    return batches.map((batch) => {
      const fingerprint = batchHash(batch);
      const previous = seen.get(batch.payoutId);
      if (previous && previous.batch_hash !== fingerprint) {
        // Backwards compatibility for pre-canonicalized batches hashed with unsorted items:
        // recompute the canonical hash from the stored row's financial fields and items before declaring conflict.
        const storedCanonical = batchHash({
          payoutId: previous.payout_id,
          payoutDate: previous.payout_date,
          currency: previous.currency,
          grossSalesMinorUnits: BigInt(previous.gross_sales_minor_units),
          refundsMinorUnits: BigInt(previous.refunds_minor_units),
          feesMinorUnits: BigInt(previous.fees_minor_units),
          netMinorUnits: BigInt(previous.net_minor_units),
          transactionCount: previous.items.length,
          items: previous.items,
        });
        if (storedCanonical !== fingerprint) {
          throw new StripePayoutError(
            "conflict",
            t("server.stripePayoutChanged", { payoutId: batch.payoutId }),
          );
        }
      }
      return toPreviewBatch(batch, previous ? "duplicate" : "new");
    });
  }

  return {
    async previewPayouts(
      userId: string,
      companyId: string,
      input: string,
    ): Promise<StripePayoutPreview> {
      return readOnly(userId, companyId, async (client) => {
        const batches = await classify(client, companyId, parseInput(input));
        const newCount = batches.filter((b) => b.status === "new").length;
        return {
          fileHash: sha256(input),
          batches,
          newCount,
          duplicateCount: batches.length - newCount,
        };
      });
    },

    async confirmPayouts(
      userId: string,
      companyId: string,
      input: string,
      fileHash: string,
    ): Promise<StripePayoutImportResult> {
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const parsed = parseInput(input);
        if (sha256(input) !== fileHash) {
          throw new StripePayoutError("conflict", t("server.statementPreviewChanged"));
        }
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const classified = await classify(client, companyId, parsed);
        const byId = new Map(parsed.map((b) => [b.payoutId, b]));
        let importedCount = 0;
        for (const row of classified) {
          if (row.status !== "new") continue;
          const batch = byId.get(row.payoutId);
          if (!batch) continue;
          await client.query(
            `INSERT INTO stripe_payout_batch (
               id, company_id, payout_id, payout_date, currency,
               gross_sales_minor_units, refunds_minor_units, fees_minor_units, net_minor_units,
               transaction_count, items, batch_hash, source_file_hash, imported_by
             ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)`,
            [
              randomUUID(),
              companyId,
              batch.payoutId,
              batch.payoutDate,
              batch.currency,
              batch.grossSalesMinorUnits.toString(),
              batch.refundsMinorUnits.toString(),
              batch.feesMinorUnits.toString(),
              batch.netMinorUnits.toString(),
              batch.transactionCount,
              JSON.stringify(batch.items),
              batchHash(batch),
              fileHash,
              userId,
            ],
          );
          importedCount += 1;
        }
        return { importedCount, duplicateCount: classified.length - importedCount };
      });
    },

    async listPayoutBatches(
      userId: string,
      companyId: string,
    ): Promise<StripePayoutBatchSummary[]> {
      return readOnly(userId, companyId, async (client) => {
        const rows = await client.query<{
          id: string;
          payout_id: string;
          payout_date: string;
          currency: Currency;
          gross_sales_minor_units: string;
          refunds_minor_units: string;
          fees_minor_units: string;
          net_minor_units: string;
          transaction_count: number;
          matched_transaction_id: string | null;
          imported_at: Date;
        }>(
          `SELECT b.id, b.payout_id, b.payout_date::text, b.currency,
                  b.gross_sales_minor_units::text, b.refunds_minor_units::text,
                  b.fees_minor_units::text, b.net_minor_units::text,
                  b.transaction_count, m.transaction_id AS matched_transaction_id, b.imported_at
           FROM stripe_payout_batch b
           LEFT JOIN active_stripe_payout_match m ON m.company_id = b.company_id AND m.batch_id = b.id
           WHERE b.company_id = $1
           ORDER BY b.payout_date DESC, b.imported_at DESC`,
          [companyId],
        );
        return rows.rows.map((r) => ({
          id: r.id,
          payoutId: r.payout_id,
          payoutDate: r.payout_date,
          currency: r.currency,
          grossSales: { currency: r.currency, minorUnits: r.gross_sales_minor_units },
          refunds: { currency: r.currency, minorUnits: r.refunds_minor_units },
          fees: { currency: r.currency, minorUnits: r.fees_minor_units },
          net: { currency: r.currency, minorUnits: r.net_minor_units },
          transactionCount: r.transaction_count,
          matchedTransactionId: r.matched_transaction_id,
          importedAt: r.imported_at.toISOString(),
        }));
      });
    },

    async listPayoutCandidates(
      userId: string,
      companyId: string,
      transactionId: string,
    ): Promise<StripePayoutCandidate[]> {
      return readOnly(userId, companyId, async (client) => {
        const txRes = await client.query<{
          evidence: SerializedStatementRow;
          provider: string;
        }>(
          "SELECT evidence, provider FROM statement_transaction WHERE company_id = $1 AND id = $2",
          [companyId, transactionId],
        );
        const tx = txRes.rows[0];
        if (!tx) throw new StripePayoutError("not-found", t("server.transactionUnavailable"));
        if (!isPayoutDepositEligible(tx.provider, tx.evidence, syncedProviders)) return [];
        const movement = deserializeMoney(tx.evidence.amount);
        if (movement.minorUnits <= 0n) return [];
        const rows = await client.query<{
          id: string;
          payout_id: string;
          payout_date: string;
          currency: Currency;
          gross_sales_minor_units: string;
          refunds_minor_units: string;
          fees_minor_units: string;
          net_minor_units: string;
          transaction_count: number;
        }>(
          `SELECT b.id, b.payout_id, b.payout_date::text, b.currency,
                  b.gross_sales_minor_units::text, b.refunds_minor_units::text,
                  b.fees_minor_units::text, b.net_minor_units::text, b.transaction_count
           FROM stripe_payout_batch b
           WHERE b.company_id = $1
             AND b.currency = $2
             AND b.net_minor_units = $3::bigint
             AND NOT EXISTS (SELECT 1 FROM active_stripe_payout_match m WHERE m.company_id = b.company_id AND m.batch_id = b.id)
           ORDER BY abs(b.payout_date - $4::date), b.payout_date DESC`,
          [companyId, movement.currency, movement.minorUnits.toString(), tx.evidence.completedDate],
        );
        const haystack = `${tx.evidence.description} ${tx.evidence.reference}`.toLowerCase();
        return rows.rows.map((r) => ({
          batchId: r.id,
          payoutId: r.payout_id,
          payoutDate: r.payout_date,
          grossSales: { currency: r.currency, minorUnits: r.gross_sales_minor_units },
          refunds: { currency: r.currency, minorUnits: r.refunds_minor_units },
          fees: { currency: r.currency, minorUnits: r.fees_minor_units },
          net: { currency: r.currency, minorUnits: r.net_minor_units },
          transactionCount: r.transaction_count,
          referenceMatch:
            haystack.includes(r.payout_id.toLowerCase()) || haystack.includes("stripe"),
        }));
      });
    },

    async matchPayout(
      userId: string,
      companyId: string,
      input: MatchStripePayoutInput,
    ): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        if (
          !input ||
          typeof input.approvalId !== "string" ||
          !input.approvalId.trim() ||
          typeof input.transactionId !== "string" ||
          !input.transactionId.trim() ||
          typeof input.evidenceHash !== "string" ||
          !input.evidenceHash.trim() ||
          typeof input.batchId !== "string" ||
          !input.batchId.trim()
        ) {
          throw new StripePayoutError("validation", t("server.treatmentApprovalRequired"));
        }

        const existingApproval = await client.query<{
          batch_id: string;
          transaction_id: string;
          evidence_hash: string;
        }>(
          `SELECT batch_id, transaction_id, evidence_hash FROM stripe_payout_match
           WHERE company_id = $1 AND approved_by = $2 AND approval_id = $3`,
          [companyId, userId, input.approvalId],
        );
        const prior = existingApproval.rows[0];
        if (prior) {
          if (
            prior.batch_id !== input.batchId ||
            prior.transaction_id !== input.transactionId ||
            prior.evidence_hash !== input.evidenceHash
          ) {
            throw new StripePayoutError("conflict", t("server.treatmentApprovalConflict"));
          }
          return;
        }

        const lockDate = await readCompanyLockDate(client, companyId);
        const txRes = await client.query<{
          evidence: SerializedStatementRow;
          evidence_hash: string;
          provider: string;
        }>(
          "SELECT evidence, evidence_hash, provider FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, input.transactionId],
        );
        const tx = txRes.rows[0];
        if (!tx) throw new StripePayoutError("not-found", t("server.transactionUnavailable"));
        if (tx.evidence_hash !== input.evidenceHash) {
          throw new StripePayoutError("conflict", t("server.transactionEvidenceChanged"));
        }
        assertDatesAfterLock(
          lockDate,
          tx.evidence.completedDate,
          (message) => new StripePayoutError("conflict", message),
        );
        if (!isPayoutDepositEligible(tx.provider, tx.evidence, syncedProviders)) {
          throw new StripePayoutError("validation", t("server.stripeMatchIneligible"));
        }

        const batchRes = await client.query<{
          id: string;
          currency: Currency;
          net_minor_units: string;
        }>(
          "SELECT id, currency, net_minor_units::text FROM stripe_payout_batch WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, input.batchId],
        );
        const batch = batchRes.rows[0];
        if (!batch) throw new StripePayoutError("not-found", t("server.stripeBatchUnavailable"));

        const movement = deserializeMoney(tx.evidence.amount);
        if (
          movement.currency !== batch.currency ||
          movement.minorUnits.toString() !== batch.net_minor_units
        ) {
          throw new StripePayoutError("validation", t("server.stripeMatchAmountMismatch"));
        }

        const txConflict = await findActiveClassification(client, companyId, [input.transactionId]);
        const batchConflict = await client.query(
          "SELECT 1 FROM active_stripe_payout_match WHERE company_id = $1 AND batch_id = $2",
          [companyId, input.batchId],
        );
        if (txConflict || batchConflict.rowCount) {
          throw new StripePayoutError("conflict", t("server.stripeAlreadyMatched"));
        }

        await client.query(
          `INSERT INTO stripe_payout_match (
             id, company_id, batch_id, transaction_id, evidence_hash, approved_by, approval_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            randomUUID(),
            companyId,
            input.batchId,
            input.transactionId,
            input.evidenceHash,
            userId,
            input.approvalId,
          ],
        );
      });
    },

    async reversePayoutMatch(
      userId: string,
      companyId: string,
      input: ReverseStripePayoutMatchInput,
    ): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
        if (!reason || reason.length > MAX_REVERSAL_REASON_LENGTH) {
          throw new StripePayoutError("validation", t("server.reversalReasonRequired"));
        }
        const lockDate = await readCompanyLockDate(client, companyId);
        const tx = await client.query<{ evidence_hash: string; completed_date: string }>(
          "SELECT evidence_hash, completed_date::text FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, input.transactionId],
        );
        if (!tx.rows[0])
          throw new StripePayoutError("not-found", t("server.transactionUnavailable"));
        if (tx.rows[0].evidence_hash !== input.evidenceHash) {
          throw new StripePayoutError("conflict", t("server.transactionEvidenceChanged"));
        }
        assertDatesAfterLock(
          lockDate,
          tx.rows[0].completed_date,
          (message) => new StripePayoutError("conflict", message),
        );
        const existing = await client.query<{ id: string; batch_id: string; active: boolean }>(
          "SELECT id, batch_id, active FROM stripe_payout_match WHERE company_id = $1 AND id = $2 AND transaction_id = $3 FOR UPDATE",
          [companyId, input.matchId, input.transactionId],
        );
        const match = existing.rows[0];
        if (!match?.active) {
          throw new StripePayoutError("conflict", t("server.treatmentNotFound"));
        }
        await client.query(
          "UPDATE stripe_payout_match SET active = false WHERE company_id = $1 AND id = $2",
          [companyId, match.id],
        );
        await client.query(
          `INSERT INTO stripe_payout_match_reversal (
             id, company_id, match_id, batch_id, transaction_id, reason, reversed_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [randomUUID(), companyId, match.id, match.batch_id, input.transactionId, reason, userId],
        );
      });
    },
  };
}
