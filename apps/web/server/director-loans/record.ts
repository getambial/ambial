import { t } from "@/i18n/server";
import "server-only";
import type { CountryPackRegistry } from "@ambial/core/country";
import type { PoolClient } from "pg";
import { countryPackRegistry } from "../../lib/country-packs";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { findActiveClassification } from "../imports/classification-guard";
import { isStatementPayment } from "../imports/statement-payment";
import { PartyStoreError, resolveCompanyParty } from "../parties/store";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { lockLoanAccount, requireLoanBusinessProfile } from "./account";
import { DirectorLoanError } from "./error";

export type RecordDirectorLoanInput = {
  transactionId: string;
  evidenceHash: string;
  partyId?: string;
};

export async function recordDirectorLoans(
  client: PoolClient,
  userId: string,
  companyId: string,
  items: RecordDirectorLoanInput[],
  registry: CountryPackRegistry = countryPackRegistry,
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
        (item.partyId !== undefined && (typeof item.partyId !== "string" || !item.partyId.trim())),
    ) ||
    new Set(items.map((item) => item.transactionId)).size !== items.length
  )
    throw new DirectorLoanError("validation", t("server.loanTransactionsRequired"));

  const lockDate = await readCompanyLockDate(client, companyId);
  const transactionIds = items.map((item) => item.transactionId);
  const receipts = await client.query<{
    id: string;
    evidence: SerializedStatementRow;
    evidence_hash: string;
    provider: string;
  }>(
    "SELECT id, evidence, evidence_hash, provider FROM statement_transaction WHERE company_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE",
    [companyId, transactionIds],
  );
  if (receipts.rows.length !== items.length)
    throw new DirectorLoanError("not-found", t("server.transactionUnavailable"));
  const reviewedByTx = new Map(items.map((item) => [item.transactionId, item]));
  for (const receipt of receipts.rows) {
    const reviewed = reviewedByTx.get(receipt.id);
    if (!reviewed || receipt.evidence_hash !== reviewed.evidenceHash)
      throw new DirectorLoanError("conflict", t("server.receiptEvidenceChanged"));
    const { type, amount } = receipt.evidence;
    if (!isStatementPayment(receipt.provider, type, amount))
      throw new DirectorLoanError("validation", t("server.loanPaymentIneligible"));
  }

  const existing = await client.query<{
    transaction_id: string;
    party_id: string;
    approved_by: string;
    evidence_hash: string;
  }>(
    "SELECT transaction_id, party_id, approved_by, evidence_hash FROM active_director_loan_advance WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
    [companyId, transactionIds],
  );
  for (const loan of existing.rows) {
    const reviewed = reviewedByTx.get(loan.transaction_id);
    if (
      !reviewed ||
      loan.approved_by !== userId ||
      loan.evidence_hash !== reviewed.evidenceHash ||
      (reviewed.partyId !== undefined && loan.party_id !== reviewed.partyId.trim())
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

  // Resolve target counterparty per pending item; cache by requested partyId within the transaction.
  const partyByKey = new Map<string, Awaited<ReturnType<typeof resolveCompanyParty>>>();
  const resolvedPending: Array<{
    receipt: (typeof pending)[number];
    party: Awaited<ReturnType<typeof resolveCompanyParty>>;
  }> = [];
  for (const receipt of pending) {
    const requestedPartyId = reviewedByTx.get(receipt.id)?.partyId;
    const cacheKey = requestedPartyId === undefined ? "__default__" : requestedPartyId.trim();
    let party = partyByKey.get(cacheKey);
    if (!party) {
      try {
        party = await resolveCompanyParty(client, companyId, userId, requestedPartyId);
      } catch (error) {
        if (error instanceof PartyStoreError) {
          throw new DirectorLoanError(error.code, error.message);
        }
        throw error;
      }
      partyByKey.set(cacheKey, party);
    }
    resolvedPending.push({ receipt, party });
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
    .sort(([a], [b]) => a.localeCompare(b))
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

  for (const { receipt, party } of resolvedPending) {
    await client.query(
      `INSERT INTO director_loan_advance (
         company_id, transaction_id, evidence_hash, currency, minor_units,
         lender_user_id, party_id, approved_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        companyId,
        receipt.id,
        receipt.evidence_hash,
        receipt.evidence.amount.currency,
        receipt.evidence.amount.minorUnits,
        party.linkedUserId,
        party.id,
        userId,
      ],
    );
  }
}
