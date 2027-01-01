import { randomUUID } from "node:crypto";
import { t } from "@/i18n/server";
import "server-only";

import { canMatchInvoicePayment, type Invoice, invoiceCurrency } from "@ambial/core/invoices";
import { deserializeMoney, parseMoney, serializeMoney } from "@ambial/core/money";
import type { Pool } from "pg";
import type { MatchPaymentInput, PaymentCandidate } from "../../lib/payments";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { MAX_REVERSAL_REASON_LENGTH } from "../../lib/treatments";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { findActiveClassification } from "../imports/classification-guard";
import { isStatementPayment } from "../imports/statement-payment";

import { StoreError } from "@/server/store-error";
import { MAX_NEW_RECEIPT_KEY_LENGTH, normalizeTrimmedIdempotencyKey } from "../idempotency-key";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";

export class PaymentMatchError extends StoreError {}

type PaymentTransaction = {
  evidence: SerializedStatementRow;
  evidence_hash: string;
  provider: string;
};
type InvoiceRow = {
  id: string;
  version: number;
  number: string | null;
  terms: Pick<Invoice, "amount" | "currency" | "issuedAt" | "payment" | "issueDate" | "customer">;
};
type MatchRow = { invoice_id: string; invoice_version: number; evidence_hash: string };
const matchingTerms = `jsonb_build_object(
  'amount', i.terms->'amount', 'currency', i.currency,
  'issuedAt', i.terms->'issuedAt', 'payment', i.terms->'payment',
  'issueDate', i.terms->'issueDate', 'customer', i.terms->'customer'
)`;

function eligible(row: PaymentTransaction, syncedProviders?: readonly string[]) {
  return isStatementPayment(row.provider, row.evidence.type, row.evidence.amount, syncedProviders);
}

function canMatch(invoice: InvoiceRow, transaction: PaymentTransaction) {
  return (
    invoice.number !== null &&
    canMatchInvoicePayment(invoice.terms, {
      amount: deserializeMoney(transaction.evidence.amount),
      date: transaction.evidence.completedDate,
    })
  );
}

function referenceMatches(reference: string, number: string) {
  const identifier = number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9_-])${identifier}($|[^a-z0-9_-])`, "i").test(reference);
}

export function paymentStore(database: Pool, connectorRegistry?: BankConnectorRegistryMap) {
  const syncedProviders = syncedBankProvidersFromRegistry(connectorRegistry);
  const unavailable = () => new PaymentMatchError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new PaymentMatchError("validation", t("server.insufficientPermission"));
  const readOnly = companyReadOnly(database, unavailable);
  const write = companyWrite(database, unavailable, forbidden);

  return {
    async listPaymentCandidates(
      userId: string,
      companyId: string,
      transactionId: string,
    ): Promise<PaymentCandidate[]> {
      return readOnly(userId, companyId, async (client) => {
        const transaction = await client.query<PaymentTransaction>(
          "SELECT evidence, evidence_hash, provider FROM statement_transaction WHERE company_id = $1 AND id = $2",
          [companyId, transactionId],
        );
        const row = transaction.rows[0];
        if (!row) throw new PaymentMatchError("not-found", t("server.transactionUnavailable"));
        if (!eligible(row, syncedProviders)) return [];
        const matched = await client.query(
          `SELECT transaction_id FROM active_invoice_payment_match WHERE company_id = $1 AND transaction_id = $2
           UNION ALL SELECT transaction_id FROM active_director_loan_advance WHERE company_id = $1 AND transaction_id = $2
           UNION ALL SELECT transaction_id FROM active_statement_treatment WHERE company_id = $1 AND transaction_id = $2
           UNION ALL SELECT transaction_id FROM active_stripe_payout_match WHERE company_id = $1 AND transaction_id = $2`,
          [companyId, transactionId],
        );
        if (matched.rowCount) return [];
        const invoices = await client.query<InvoiceRow>(
          `SELECT i.id, i.version, i.number, ${matchingTerms} AS terms FROM invoice i
           LEFT JOIN active_invoice_payment_match m ON m.company_id = i.company_id AND m.invoice_id = i.id
           WHERE i.company_id = $1 AND i.number IS NOT NULL AND m.invoice_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM invoice_void v WHERE v.company_id = i.company_id AND v.invoice_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM invoice_credit_note cn WHERE cn.company_id = i.company_id AND cn.invoice_id = i.id)
             AND i.currency = $2
             AND i.gross_minor_units = $3::numeric
             AND i.terms->>'issueDate' <= $4
             AND i.terms->>'issuedAt' IS NOT NULL AND i.terms->>'payment' IS NULL
           ORDER BY i.created_at, i.id`,
          [
            companyId,
            row.evidence.amount.currency,
            row.evidence.amount.minorUnits,
            row.evidence.completedDate,
          ],
        );
        return invoices.rows.flatMap((invoice) => {
          if (!invoice.number || !canMatch(invoice, row)) return [];
          return [
            {
              invoiceId: invoice.id,
              version: invoice.version,
              number: invoice.number,
              customer: invoice.terms.customer,
              amount: serializeMoney(
                parseMoney(invoice.terms.amount, invoiceCurrency(invoice.terms)),
              ),
              referenceMatch: referenceMatches(row.evidence.reference, invoice.number),
            },
          ];
        });
      });
    },

    async matchPayment(userId: string, companyId: string, input: MatchPaymentInput): Promise<void> {
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const approvalId = normalizeTrimmedIdempotencyKey(
          input?.approvalId,
          MAX_NEW_RECEIPT_KEY_LENGTH,
        );
        if (!approvalId) {
          throw new PaymentMatchError("validation", t("server.paymentMatchApprovalRequired"));
        }
        const confirmation = JSON.stringify({
          transactionId: input.transactionId,
          evidenceHash: input.evidenceHash,
          invoiceId: input.invoiceId,
          invoiceVersion: input.invoiceVersion,
        });
        const receipt = await client.query(
          `INSERT INTO invoice_payment_match_approval (company_id, approved_by, approval_id, confirmation)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT DO NOTHING
           RETURNING approval_id`,
          [companyId, userId, approvalId, confirmation],
        );
        const alreadyClaimed = !receipt.rowCount;
        let priorMatchId: string | null = null;
        if (alreadyClaimed) {
          const prior = await client.query<{ matches: boolean; match_id: string | null }>(
            `SELECT confirmation = $4::jsonb AS matches, match_id
             FROM invoice_payment_match_approval
             WHERE company_id = $1 AND approved_by = $2 AND approval_id = $3`,
            [companyId, userId, approvalId, confirmation],
          );
          if (!prior.rows[0]?.matches) {
            throw new PaymentMatchError("conflict", t("server.transactionAlreadyInvoicePayment"));
          }
          priorMatchId = prior.rows[0].match_id;
        }
        const lockDate = await readCompanyLockDate(client, companyId);
        const transaction = await client.query<PaymentTransaction>(
          "SELECT evidence, evidence_hash, provider FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, input.transactionId],
        );
        const row = transaction.rows[0];
        if (!row) throw new PaymentMatchError("not-found", t("server.transactionUnavailable"));
        if (row.evidence_hash !== input.evidenceHash)
          throw new PaymentMatchError("conflict", t("server.transactionEvidenceChanged"));
        const matches = await client.query<MatchRow & { id: string }>(
          "SELECT id, invoice_id, invoice_version, evidence_hash FROM active_invoice_payment_match WHERE company_id = $1 AND transaction_id = $2",
          [companyId, input.transactionId],
        );
        const saved = matches.rows[0];
        if (alreadyClaimed) {
          if (
            !saved ||
            !priorMatchId ||
            saved.id !== priorMatchId ||
            saved.invoice_id !== input.invoiceId ||
            saved.invoice_version !== input.invoiceVersion ||
            saved.evidence_hash !== input.evidenceHash
          ) {
            throw new PaymentMatchError(
              "conflict",
              t("server.paymentMatchApprovalAlreadyReversed"),
            );
          }
          return;
        }
        const conflict = await findActiveClassification(
          client,
          companyId,
          [input.transactionId],
          ["invoice-payment"],
        );
        if (conflict)
          throw new PaymentMatchError(
            "conflict",
            conflict.kind === "director-loan"
              ? t("server.receiptRecordedAsLoan")
              : t("server.treatmentAlreadyClassified"),
          );
        const invoices = await client.query<InvoiceRow>(
          `SELECT i.id, i.version, i.number, ${matchingTerms} AS terms FROM invoice i WHERE i.company_id = $1 AND i.id = $2 FOR UPDATE`,
          [companyId, input.invoiceId],
        );
        const invoice = invoices.rows[0];
        if (!invoice) throw new PaymentMatchError("not-found", t("server.invoiceUnavailable"));
        const voided = await client.query(
          "SELECT 1 FROM invoice_void WHERE company_id = $1 AND invoice_id = $2",
          [companyId, input.invoiceId],
        );
        if (voided.rowCount) {
          throw new PaymentMatchError("conflict", t("server.invoiceVoidedCannotMatch"));
        }
        const credited = await client.query(
          "SELECT 1 FROM invoice_credit_note WHERE company_id = $1 AND invoice_id = $2",
          [companyId, input.invoiceId],
        );
        if (credited.rowCount) {
          throw new PaymentMatchError("conflict", t("server.invoiceCreditedCannotMatch"));
        }
        if (invoice.version !== input.invoiceVersion)
          throw new PaymentMatchError("conflict", t("server.invoicePaymentVersionChanged"));
        if (saved) {
          throw new PaymentMatchError("conflict", t("server.transactionAlreadyInvoicePayment"));
        }
        const paid = await client.query(
          "SELECT invoice_id FROM active_invoice_payment_match WHERE company_id = $1 AND invoice_id = $2",
          [companyId, input.invoiceId],
        );
        if (paid.rowCount) throw new PaymentMatchError("conflict", t("server.invoiceAlreadyPaid"));
        assertDatesAfterLock(
          lockDate,
          row.evidence.completedDate,
          (message) => new PaymentMatchError("conflict", message),
        );
        if (!eligible(row, syncedProviders) || !canMatch(invoice, row))
          throw new PaymentMatchError("validation", t("server.invoicePaymentIneligible"));
        const insertedMatch = await client.query<{ id: string }>(
          "INSERT INTO invoice_payment_match (company_id, transaction_id, invoice_id, evidence_hash, invoice_version, approved_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
          [
            companyId,
            input.transactionId,
            input.invoiceId,
            input.evidenceHash,
            input.invoiceVersion,
            userId,
          ],
        );
        await client.query(
          `UPDATE invoice_payment_match_approval
           SET match_id = $4
           WHERE company_id = $1 AND approved_by = $2 AND approval_id = $3`,
          [companyId, userId, approvalId, insertedMatch.rows[0]?.id ?? null],
        );
      });
    },

    async reversePaymentMatch(
      userId: string,
      companyId: string,
      input: { transactionId: string; evidenceHash: string; matchId: string; reason: string },
    ): Promise<void> {
      const reason = typeof input.reason === "string" ? input.reason.trim() : "";
      if (!reason || reason.length > MAX_REVERSAL_REASON_LENGTH) {
        throw new PaymentMatchError("validation", t("server.reversalReasonRequired"));
      }
      const requestedMatchId = typeof input.matchId === "string" ? input.matchId.trim() : "";
      if (!requestedMatchId) {
        throw new PaymentMatchError("validation", t("server.paymentMatchReversalIdRequired"));
      }
      return write(userId, companyId, "bookkeeping.write", async (client) => {
        const lockDate = await readCompanyLockDate(client, companyId);
        const txResult = await client.query<{ evidence_hash: string; completed_date: string }>(
          "SELECT evidence_hash, completed_date::text FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, input.transactionId],
        );
        const tx = txResult.rows[0];
        if (!tx) throw new PaymentMatchError("not-found", t("server.transactionUnavailable"));
        if (tx.evidence_hash !== input.evidenceHash) {
          throw new PaymentMatchError("conflict", t("server.transactionEvidenceChanged"));
        }

        const activeResult = await client.query<{ id: string; invoice_id: string }>(
          `SELECT id, invoice_id
           FROM invoice_payment_match
           WHERE company_id = $1 AND transaction_id = $2 AND active
           FOR UPDATE`,
          [companyId, input.transactionId],
        );
        const match = activeResult.rows[0];
        if (!match || match.id !== requestedMatchId) {
          const priorReversal = await client.query<{ reversed_by: string; reason: string }>(
            `SELECT reversed_by, reason
             FROM invoice_payment_match_reversal
             WHERE company_id = $1 AND match_id = $2 AND transaction_id = $3`,
            [companyId, requestedMatchId, input.transactionId],
          );
          const existing = priorReversal.rows[0];
          if (existing && existing.reversed_by === userId && existing.reason === reason) {
            return;
          }
          throw new PaymentMatchError("conflict", t("server.paymentMatchNotActive"));
        }
        assertDatesAfterLock(
          lockDate,
          tx.completed_date,
          (message) => new PaymentMatchError("conflict", message),
        );

        await client.query(
          "UPDATE invoice_payment_match SET active = false WHERE company_id = $1 AND id = $2",
          [companyId, match.id],
        );
        await client.query(
          `INSERT INTO invoice_payment_match_reversal (id, company_id, match_id, invoice_id, transaction_id, reason, reversed_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            randomUUID(),
            companyId,
            match.id,
            match.invoice_id,
            input.transactionId,
            reason,
            userId,
          ],
        );
      });
    },
  };
}
