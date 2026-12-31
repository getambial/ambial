import { t } from "@/i18n/server";
import "server-only";
import type { CountryPackRegistry } from "@ambial/core/country";
import type { PoolClient } from "pg";
import { countryPackRegistry } from "../../lib/country-packs";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { findActiveClassification } from "../imports/classification-guard";
import { isStatementPayment } from "../imports/statement-payment";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { lockLoanAccount, requireLoanBusinessProfile } from "./account";
import { DirectorLoanError } from "./error";

export type RecordDirectorLoanInput = { transactionId: string; evidenceHash: string };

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
        !item.evidenceHash.trim(),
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
  const reviewed = new Map(items.map((item) => [item.transactionId, item.evidenceHash]));
  for (const receipt of receipts.rows) {
    if (receipt.evidence_hash !== reviewed.get(receipt.id))
      throw new DirectorLoanError("conflict", t("server.receiptEvidenceChanged"));
    const { type, amount } = receipt.evidence;
    if (!isStatementPayment(receipt.provider, type, amount))
      throw new DirectorLoanError("validation", t("server.loanPaymentIneligible"));
  }

  const existing = await client.query<{
    transaction_id: string;
    lender_user_id: string;
    evidence_hash: string;
  }>(
    "SELECT transaction_id, lender_user_id, evidence_hash FROM active_director_loan_advance WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
    [companyId, transactionIds],
  );
  for (const loan of existing.rows)
    if (loan.lender_user_id !== userId || loan.evidence_hash !== reviewed.get(loan.transaction_id))
      throw new DirectorLoanError("conflict", t("server.receiptAlreadyLoan"));

  const savedIds = new Set(existing.rows.map((loan) => loan.transaction_id));
  const pending = receipts.rows.filter((receipt) => !savedIds.has(receipt.id));
  if (!pending.length) return;
  assertDatesAfterLock(
    lockDate,
    pending.map((receipt) => receipt.evidence.completedDate),
    (message) => new DirectorLoanError("conflict", message),
  );
  await requireLoanBusinessProfile(client, companyId, registry);
  const currencies = [
    ...new Set(pending.map((receipt) => receipt.evidence.amount.currency)),
  ].sort();
  for (const currency of currencies) await lockLoanAccount(client, companyId, userId, currency);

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
  for (const receipt of pending) {
    const { amount } = receipt.evidence;
    await client.query(
      "INSERT INTO director_loan_advance (company_id, transaction_id, evidence_hash, currency, minor_units, lender_user_id, approved_by) VALUES ($1,$2,$3,$4,$5,$6,$6)",
      [companyId, receipt.id, receipt.evidence_hash, amount.currency, amount.minorUnits, userId],
    );
  }
}
