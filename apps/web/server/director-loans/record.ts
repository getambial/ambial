import { t } from "@/i18n/server";
import "server-only";
import type { CountryPackRegistry } from "@ambial/core/country";
import type { PoolClient } from "pg";
import { countryPackRegistry } from "../../lib/country-packs";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { findActiveClassification } from "../imports/classification-guard";
import {
  compareCodeUnits,
  MAX_NEW_RECEIPT_KEY_LENGTH,
  normalizeTrimmedIdempotencyKey,
} from "../idempotency-key";
import { isStatementPayment } from "../imports/statement-payment";
import { PartyStoreError, resolveCompanyParty } from "../parties/store";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { lockLoanAccount, requireLoanBusinessProfile } from "./account";
import { DirectorLoanError } from "./error";

export type RecordDirectorLoanInput = {
  transactionId: string;
  evidenceHash: string;
  approvalId: string;
  partyId?: string;
};

const DEFAULT_PARTY_KEY = Symbol("default-party");

export async function recordDirectorLoans(
  client: PoolClient,
  userId: string,
  companyId: string,
  items: RecordDirectorLoanInput[],
  registry: CountryPackRegistry = countryPackRegistry,
  syncedProviders?: readonly string[],
): Promise<void> {
  if (
    !Array.isArray(items) ||
    !items.length ||
    items.some(
      (item) =>
        !item ||
        typeof item.transactionId !== "string" ||
        !item.transactionId.trim() ||
        typeof item.evidenceHash !== "string" ||
        !item.evidenceHash.trim() ||
        !normalizeTrimmedIdempotencyKey(item.approvalId, MAX_NEW_RECEIPT_KEY_LENGTH) ||
        (item.partyId !== undefined && (typeof item.partyId !== "string" || !item.partyId.trim())),
    ) ||
    new Set(items.map((item) => item.transactionId)).size !== items.length
  )
    throw new DirectorLoanError("validation", t("server.loanTransactionsRequired"));

  const normalizedItems = items.map((item) => ({
    transactionId: item.transactionId,
    evidenceHash: item.evidenceHash,
    approvalId: normalizeTrimmedIdempotencyKey(item.approvalId, MAX_NEW_RECEIPT_KEY_LENGTH) ?? "",
    partyId: item.partyId === undefined ? undefined : item.partyId.trim(),
  }));

  // Claim durable approval receipts in deterministic approvalId order BEFORE locking transactions
  // so concurrent requests reusing the same approvalId across disjoint transactions serialize on
  // the primary key and reject atomically, and migrated legacy advances acknowledged once cannot
  // be replayed after a subsequent reversal.
  const itemsByApprovalId = new Map<string, typeof normalizedItems>();
  for (const item of normalizedItems) {
    const bucket = itemsByApprovalId.get(item.approvalId) ?? [];
    bucket.push(item);
    itemsByApprovalId.set(item.approvalId, bucket);
  }
  const sortedApprovalIds = [...itemsByApprovalId.keys()].sort(compareCodeUnits);
  const previouslyClaimedApprovals = new Set<string>();
  for (const approvalId of sortedApprovalIds) {
    const group = itemsByApprovalId.get(approvalId) ?? [];
    const confirmation = JSON.stringify(
      [...group]
        .sort((a, b) => compareCodeUnits(a.transactionId, b.transactionId))
        .map(({ transactionId, evidenceHash, partyId }) => ({
          transactionId,
          evidenceHash,
          partyId: partyId ?? null,
        })),
    );
    const claimed = await client.query(
      `INSERT INTO director_loan_advance_approval (company_id, approved_by, approval_id, confirmation)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING approval_id`,
      [companyId, userId, approvalId, confirmation],
    );
    if (!claimed.rowCount) {
      const prior = await client.query<{ matches: boolean }>(
        `SELECT confirmation = $4::jsonb AS matches
         FROM director_loan_advance_approval
         WHERE company_id = $1 AND approved_by = $2 AND approval_id = $3`,
        [companyId, userId, approvalId, confirmation],
      );
      if (!prior.rows[0]?.matches) {
        throw new DirectorLoanError("conflict", t("server.receiptAlreadyLoan"));
      }
      previouslyClaimedApprovals.add(approvalId);
    }
  }

  const lockDate = await readCompanyLockDate(client, companyId);
  const transactionIds = normalizedItems.map((item) => item.transactionId);
  const receipts = await client.query<{
    id: string;
    evidence: SerializedStatementRow;
    evidence_hash: string;
    provider: string;
  }>(
    "SELECT id, evidence, evidence_hash, provider FROM statement_transaction WHERE company_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE",
    [companyId, transactionIds],
  );
  if (receipts.rows.length !== normalizedItems.length)
    throw new DirectorLoanError("not-found", t("server.transactionUnavailable"));
  const reviewedByTx = new Map(normalizedItems.map((item) => [item.transactionId, item]));
  for (const receipt of receipts.rows) {
    const reviewed = reviewedByTx.get(receipt.id);
    if (!reviewed || receipt.evidence_hash !== reviewed.evidenceHash)
      throw new DirectorLoanError("conflict", t("server.receiptEvidenceChanged"));
    const { type, amount } = receipt.evidence;
    if (!isStatementPayment(receipt.provider, type, amount, syncedProviders))
      throw new DirectorLoanError("validation", t("server.loanPaymentIneligible"));
  }

  const existing = await client.query<{
    transaction_id: string;
    party_id: string;
    approved_by: string;
    evidence_hash: string;
    approval_id: string | null;
  }>(
    `SELECT transaction_id, party_id, approved_by, evidence_hash, approval_id
     FROM director_loan_advance
     WHERE company_id = $1 AND transaction_id = ANY($2::text[]) AND active`,
    [companyId, transactionIds],
  );
  const activeByTx = new Map(existing.rows.map((loan) => [loan.transaction_id, loan]));

  // Any previously claimed approval whose target transaction is no longer active was reversed and
  // must not be re-created on replay.
  for (const item of normalizedItems) {
    if (previouslyClaimedApprovals.has(item.approvalId) && !activeByTx.has(item.transactionId)) {
      throw new DirectorLoanError("conflict", t("server.loanApprovalAlreadyReversed"));
    }
  }

  for (const loan of existing.rows) {
    const reviewed = reviewedByTx.get(loan.transaction_id);
    if (
      !reviewed ||
      loan.approved_by !== userId ||
      (loan.approval_id !== null && loan.approval_id !== reviewed.approvalId) ||
      loan.evidence_hash !== reviewed.evidenceHash ||
      (reviewed.partyId !== undefined && loan.party_id !== reviewed.partyId)
    ) {
      throw new DirectorLoanError("conflict", t("server.receiptAlreadyLoan"));
    }
  }

  const savedIds = new Set(existing.rows.map((loan) => loan.transaction_id));
  const pending = receipts.rows.filter((receipt) => !savedIds.has(receipt.id));
  if (!pending.length) return;
  assertDatesAfterLock(
    lockDate,
    pending.map((receipt) => receipt.evidence.completedDate),
    (message) => new DirectorLoanError("conflict", message),
  );
  await requireLoanBusinessProfile(client, companyId, registry);

  // Resolve target counterparty per pending item; use a non-string Symbol key for omitted partyId
  // so an explicit string partyId can never collide with the default-party cache slot.
  const partyByKey = new Map<
    string | typeof DEFAULT_PARTY_KEY,
    Awaited<ReturnType<typeof resolveCompanyParty>>
  >();
  const resolvedPending: Array<{
    receipt: (typeof pending)[number];
    item: (typeof normalizedItems)[number];
    party: Awaited<ReturnType<typeof resolveCompanyParty>>;
  }> = [];
  for (const receipt of pending) {
    const item = reviewedByTx.get(receipt.id);
    if (!item) continue;
    const cacheKey = item.partyId === undefined ? DEFAULT_PARTY_KEY : item.partyId;
    let party = partyByKey.get(cacheKey);
    if (!party) {
      try {
        party = await resolveCompanyParty(client, companyId, userId, item.partyId);
      } catch (error) {
        if (error instanceof PartyStoreError) {
          throw new DirectorLoanError(error.code, error.message);
        }
        throw error;
      }
      partyByKey.set(cacheKey, party);
    }
    resolvedPending.push({ receipt, item, party });
  }

  // Acquire per-(party, currency) advisory locks in deterministic sorted order.
  const lockKeys = [
    ...new Map(
      resolvedPending.map(({ receipt, party }) => [
        `${party.id}\0${receipt.evidence.amount.currency}`,
        { partyId: party.id, currency: receipt.evidence.amount.currency },
      ]),
    ).entries(),
  ]
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([, value]) => value);
  for (const { partyId, currency } of lockKeys) {
    await lockLoanAccount(client, companyId, partyId, currency);
  }

  const conflict = await findActiveClassification(
    client,
    companyId,
    pending.map((receipt) => receipt.id),
    ["director-loan"],
  );
  if (conflict)
    throw new DirectorLoanError(
      "conflict",
      conflict.kind === "invoice-payment"
        ? t("server.receiptAlreadyInvoicePayment")
        : t("server.treatmentAlreadyClassified"),
    );

  for (const { receipt, item, party } of resolvedPending) {
    await client.query(
      `INSERT INTO director_loan_advance (
         company_id, transaction_id, evidence_hash, currency, minor_units,
         lender_user_id, party_id, approved_by, approval_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        companyId,
        receipt.id,
        receipt.evidence_hash,
        receipt.evidence.amount.currency,
        receipt.evidence.amount.minorUnits,
        party.linkedUserId,
        party.id,
        userId,
        item.approvalId,
      ],
    );
  }
}
