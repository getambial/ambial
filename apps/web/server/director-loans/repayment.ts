import { t } from "@/i18n/server";
import "server-only";
import type { CountryPackRegistry } from "@ambial/core/country";
import { previewLoanRepayment } from "@ambial/core/loans";
import { createMoney, deserializeMoney } from "@ambial/core/money";
import type { PoolClient } from "pg";
import { countryPackRegistry } from "../../lib/country-packs";
import type {
  DirectorLoanRepaymentPreview,
  PreviewDirectorLoanRepaymentInput,
  RecordDirectorLoanRepaymentInput,
} from "../../lib/loan-repayments";
import type { SerializedStatementRow } from "../../lib/statement-import";
import { findActiveClassification } from "../imports/classification-guard";
import { isStatementLoanRepayment } from "../imports/statement-loan-repayment";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { lockLoanAccount, requireLoanBusinessProfile } from "./account";
import { DirectorLoanError } from "./error";

type RepaymentTransaction = {
  evidence: SerializedStatementRow;
  evidence_hash: string;
  provider: string;
};

async function repaymentTransaction(
  client: PoolClient,
  companyId: string,
  input: PreviewDirectorLoanRepaymentInput,
) {
  const { rows } = await client.query<RepaymentTransaction>(
    "SELECT evidence, evidence_hash, provider FROM statement_transaction WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, input.transactionId],
  );
  const transaction = rows[0];
  if (!transaction) throw new DirectorLoanError("not-found", t("server.transactionUnavailable"));
  if (transaction.evidence_hash !== input.evidenceHash)
    throw new DirectorLoanError("conflict", t("server.paymentEvidenceChanged"));
  if (!isStatementLoanRepayment(transaction.provider, transaction.evidence))
    throw new DirectorLoanError("validation", t("server.repaymentPaymentIneligible"));
  return transaction;
}

async function preview(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: PreviewDirectorLoanRepaymentInput,
  transaction: RepaymentTransaction,
  registry: CountryPackRegistry,
): Promise<DirectorLoanRepaymentPreview> {
  await requireLoanBusinessProfile(client, companyId, registry);
  const { amount, completedDate } = transaction.evidence;
  await lockLoanAccount(client, companyId, userId, amount.currency);
  const conflict = await findActiveClassification(
    client,
    companyId,
    [input.transactionId],
    ["loan-repayment"],
  );
  if (conflict)
    throw new DirectorLoanError(
      "conflict",
      conflict.kind === "expense"
        ? t("server.paymentAlreadyExpense")
        : t("server.treatmentAlreadyClassified"),
    );
  const balances = await client.query<{ before: string; minimum: string }>(
    `WITH movements AS (
       SELECT t.completed_date, a.minor_units FROM active_director_loan_advance a
       JOIN statement_transaction t ON t.company_id = a.company_id AND t.id = a.transaction_id
       WHERE a.company_id = $1 AND a.lender_user_id = $2 AND a.currency = $3
       UNION ALL
       SELECT p.expense_date, p.minor_units FROM personal_expense p
       WHERE p.company_id = $1 AND p.paid_by = $2 AND p.currency = $3
         AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
       UNION ALL
       SELECT t.completed_date, -r.minor_units FROM active_director_loan_repayment r
       JOIN statement_transaction t ON t.company_id = r.company_id AND t.id = r.transaction_id
       WHERE r.company_id = $1 AND r.lender_user_id = $2 AND r.currency = $3
       UNION ALL
       SELECT o.as_of_date, o.minor_units::numeric FROM company_opening_balance o
       WHERE o.company_id = $1 AND o.account_kind = 'director-loan' AND o.payer_user_id = $2 AND o.currency = $3
       UNION ALL SELECT $4::date, 0::numeric
     ), balances AS (
       SELECT completed_date, sum(sum(minor_units)) OVER (ORDER BY completed_date) AS balance
       FROM movements GROUP BY completed_date
     )
     SELECT (SELECT balance::text FROM balances WHERE completed_date = $4::date) AS before,
       (SELECT min(balance)::text FROM balances WHERE completed_date >= $4::date) AS minimum`,
    [companyId, userId, amount.currency, completedDate],
  );
  const balance = balances.rows[0];
  if (!balance) throw new Error("Loan balance unavailable.");
  return previewLoanRepayment({
    balanceOnDate: createMoney(BigInt(balance.before), amount.currency),
    lowestBalanceFromDate: createMoney(BigInt(balance.minimum), amount.currency),
    withdrawal: deserializeMoney(amount),
  });
}

export async function previewDirectorLoanRepayment(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: PreviewDirectorLoanRepaymentInput,
  registry: CountryPackRegistry = countryPackRegistry,
) {
  const transaction = await repaymentTransaction(client, companyId, input);
  const existing = await client.query(
    "SELECT 1 FROM active_director_loan_repayment WHERE company_id = $1 AND transaction_id = $2",
    [companyId, input.transactionId],
  );
  if (existing.rowCount)
    throw new DirectorLoanError("conflict", t("server.paymentAlreadyRepayment"));
  return preview(client, userId, companyId, input, transaction, registry);
}

export async function recordDirectorLoanRepayment(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: RecordDirectorLoanRepaymentInput,
  registry: CountryPackRegistry = countryPackRegistry,
): Promise<void> {
  let expectedBefore: ReturnType<typeof deserializeMoney>;
  try {
    expectedBefore = deserializeMoney(input.expectedBefore);
  } catch {
    throw new DirectorLoanError("validation", t("server.loanBalanceReviewRequired"));
  }
  const lockDate = await readCompanyLockDate(client, companyId);
  const transaction = await repaymentTransaction(client, companyId, input);
  const existing = await client.query<{
    lender_user_id: string;
    evidence_hash: string;
    currency: string;
    expected_before_minor_units: string;
  }>(
    "SELECT lender_user_id, evidence_hash, currency, expected_before_minor_units FROM active_director_loan_repayment WHERE company_id = $1 AND transaction_id = $2",
    [companyId, input.transactionId],
  );
  const saved = existing.rows[0];
  if (saved) {
    if (
      saved.lender_user_id === userId &&
      saved.evidence_hash === input.evidenceHash &&
      saved.currency === expectedBefore.currency &&
      saved.expected_before_minor_units === expectedBefore.minorUnits.toString()
    )
      return;
    throw new DirectorLoanError("conflict", t("server.paymentAlreadyRepayment"));
  }
  assertDatesAfterLock(
    lockDate,
    transaction.evidence.completedDate,
    (message) => new DirectorLoanError("conflict", message),
  );
  const reviewed = await preview(client, userId, companyId, input, transaction, registry);
  if (
    reviewed.before.currency !== expectedBefore.currency ||
    reviewed.before.minorUnits !== expectedBefore.minorUnits.toString()
  )
    throw new DirectorLoanError("conflict", t("server.loanBalanceChanged"));
  if (!reviewed.eligible)
    throw new DirectorLoanError(
      BigInt(reviewed.before.minorUnits) >= BigInt(reviewed.repayment.minorUnits)
        ? "conflict"
        : "validation",
      t("server.repaymentExceedsBalance"),
    );
  await client.query(
    "INSERT INTO director_loan_repayment (company_id, transaction_id, evidence_hash, currency, minor_units, expected_before_minor_units, lender_user_id, approved_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)",
    [
      companyId,
      input.transactionId,
      input.evidenceHash,
      reviewed.repayment.currency,
      reviewed.repayment.minorUnits,
      reviewed.before.minorUnits,
      userId,
    ],
  );
}
