import { randomUUID } from "node:crypto";
import type { Currency } from "@ambial/core/money";
import type { PoolClient } from "pg";
import { t } from "@/i18n/server";
import { MAX_REVERSAL_REASON_LENGTH } from "../../lib/treatments";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { lockLoanAccount } from "./account";
import { DirectorLoanError } from "./error";

export type ReverseDirectorLoanInput = {
  transactionId: string;
  evidenceHash: string;
  reason: string;
  /** Immutable ID of the specific advance or repayment record being reversed. */
  recordId?: string;
};

function validateReason(reason: unknown): string {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (!trimmed || trimmed.length > MAX_REVERSAL_REASON_LENGTH) {
    throw new DirectorLoanError("validation", t("server.reversalReasonRequired"));
  }
  return trimmed;
}

export async function reverseDirectorLoanAdvance(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: ReverseDirectorLoanInput,
): Promise<void> {
  const reason = validateReason(input.reason);
  const lockDate = await readCompanyLockDate(client, companyId);
  const txResult = await client.query<{ evidence_hash: string; completed_date: string }>(
    "SELECT evidence_hash, completed_date::text FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, input.transactionId],
  );
  const tx = txResult.rows[0];
  if (!tx) throw new DirectorLoanError("not-found", t("server.transactionUnavailable"));
  if (tx.evidence_hash !== input.evidenceHash) {
    throw new DirectorLoanError("conflict", t("server.receiptEvidenceChanged"));
  }
  assertDatesAfterLock(
    lockDate,
    tx.completed_date,
    (message) => new DirectorLoanError("conflict", message),
  );

  const requestedRecordId =
    input.recordId !== undefined
      ? typeof input.recordId === "string"
        ? input.recordId.trim()
        : ""
      : undefined;
  if (requestedRecordId !== undefined && !requestedRecordId) {
    throw new DirectorLoanError("validation", t("server.loanAdvanceNotActive"));
  }

  const activeResult = await client.query<{
    id: string;
    party_id: string;
    currency: Currency;
  }>(
    `SELECT id, party_id, currency
     FROM director_loan_advance
     WHERE company_id = $1 AND transaction_id = $2 AND active
     FOR UPDATE`,
    [companyId, input.transactionId],
  );
  const advance = activeResult.rows[0];
  if (!advance || (requestedRecordId !== undefined && advance.id !== requestedRecordId)) {
    if (requestedRecordId !== undefined) {
      const priorReversal = await client.query<{ reversed_by: string; reason: string }>(
        `SELECT reversed_by, reason
         FROM director_loan_advance_reversal
         WHERE company_id = $1 AND advance_id = $2 AND transaction_id = $3`,
        [companyId, requestedRecordId, input.transactionId],
      );
      const existing = priorReversal.rows[0];
      if (existing && existing.reversed_by === userId && existing.reason === reason) {
        return;
      }
    }
    throw new DirectorLoanError("conflict", t("server.loanAdvanceNotActive"));
  }

  await lockLoanAccount(client, companyId, advance.party_id, advance.currency);

  // Verify no active director loan repayment becomes overpaid once this advance is removed.
  const check = await client.query<{ violated: boolean }>(
    `WITH repayments AS (
       SELECT t.completed_date FROM active_director_loan_repayment r
       JOIN statement_transaction t ON t.company_id = r.company_id AND t.id = r.transaction_id
       WHERE r.company_id = $1 AND r.party_id = $2 AND r.currency = $3
     ), movements AS (
       SELECT t.completed_date, a.minor_units::numeric AS minor_units FROM active_director_loan_advance a
       JOIN statement_transaction t ON t.company_id = a.company_id AND t.id = a.transaction_id
       WHERE a.company_id = $1 AND a.party_id = $2 AND a.currency = $3 AND a.id <> $4
       UNION ALL
       SELECT p.expense_date, p.minor_units::numeric FROM personal_expense p
       WHERE p.company_id = $1 AND p.party_id = $2 AND p.currency = $3
         AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
       UNION ALL
       SELECT t.completed_date, -(r.minor_units::numeric) FROM active_director_loan_repayment r
       JOIN statement_transaction t ON t.company_id = r.company_id AND t.id = r.transaction_id
       WHERE r.company_id = $1 AND r.party_id = $2 AND r.currency = $3
       UNION ALL
       SELECT o.as_of_date, o.minor_units::numeric FROM company_opening_balance o
       WHERE o.company_id = $1 AND o.account_kind = 'director-loan' AND o.party_id = $2 AND o.currency = $3
     ), daily AS (
       SELECT completed_date, sum(minor_units) AS delta FROM movements GROUP BY completed_date
     ), running AS (
       SELECT completed_date, sum(delta) OVER (ORDER BY completed_date) AS balance FROM daily
     )
     SELECT EXISTS (
       SELECT 1 FROM repayments rep
       LEFT JOIN running run ON run.completed_date >= rep.completed_date
       WHERE run.balance IS NULL OR run.balance < 0
     ) AS violated`,
    [companyId, advance.party_id, advance.currency, advance.id],
  );
  if (check.rows[0]?.violated) {
    throw new DirectorLoanError("conflict", t("server.loanAdvanceRepaymentConflict"));
  }

  await client.query(
    "UPDATE director_loan_advance SET active = false WHERE company_id = $1 AND id = $2",
    [companyId, advance.id],
  );
  await client.query(
    `INSERT INTO director_loan_advance_reversal (id, company_id, advance_id, transaction_id, reason, reversed_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), companyId, advance.id, input.transactionId, reason, userId],
  );
}

export async function reverseDirectorLoanRepayment(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: ReverseDirectorLoanInput,
): Promise<void> {
  const reason = validateReason(input.reason);
  const lockDate = await readCompanyLockDate(client, companyId);
  const txResult = await client.query<{ evidence_hash: string; completed_date: string }>(
    "SELECT evidence_hash, completed_date::text FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, input.transactionId],
  );
  const tx = txResult.rows[0];
  if (!tx) throw new DirectorLoanError("not-found", t("server.transactionUnavailable"));
  if (tx.evidence_hash !== input.evidenceHash) {
    throw new DirectorLoanError("conflict", t("server.paymentEvidenceChanged"));
  }
  assertDatesAfterLock(
    lockDate,
    tx.completed_date,
    (message) => new DirectorLoanError("conflict", message),
  );

  const requestedRecordId =
    input.recordId !== undefined
      ? typeof input.recordId === "string"
        ? input.recordId.trim()
        : ""
      : undefined;
  if (requestedRecordId !== undefined && !requestedRecordId) {
    throw new DirectorLoanError("validation", t("server.loanRepaymentNotActive"));
  }

  const activeResult = await client.query<{
    id: string;
    party_id: string;
    currency: Currency;
  }>(
    `SELECT id, party_id, currency
     FROM director_loan_repayment
     WHERE company_id = $1 AND transaction_id = $2 AND active
     FOR UPDATE`,
    [companyId, input.transactionId],
  );
  const repayment = activeResult.rows[0];
  if (!repayment || (requestedRecordId !== undefined && repayment.id !== requestedRecordId)) {
    if (requestedRecordId !== undefined) {
      const priorReversal = await client.query<{ reversed_by: string; reason: string }>(
        `SELECT reversed_by, reason
         FROM director_loan_repayment_reversal
         WHERE company_id = $1 AND repayment_id = $2 AND transaction_id = $3`,
        [companyId, requestedRecordId, input.transactionId],
      );
      const existing = priorReversal.rows[0];
      if (existing && existing.reversed_by === userId && existing.reason === reason) {
        return;
      }
    }
    throw new DirectorLoanError("conflict", t("server.loanRepaymentNotActive"));
  }

  await lockLoanAccount(client, companyId, repayment.party_id, repayment.currency);

  await client.query(
    "UPDATE director_loan_repayment SET active = false WHERE company_id = $1 AND id = $2",
    [companyId, repayment.id],
  );
  await client.query(
    `INSERT INTO director_loan_repayment_reversal (id, company_id, repayment_id, transaction_id, reason, reversed_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), companyId, repayment.id, input.transactionId, reason, userId],
  );
}
