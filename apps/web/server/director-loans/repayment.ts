import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { t } from "@/i18n/server";
import "server-only";
import type { CountryPackRegistry } from "@ambial/core/country";
import { previewLoanRepayment } from "@ambial/core/loans";
import { type Currency, createMoney, deserializeMoney } from "@ambial/core/money";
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
import { PartyStoreError, resolveCompanyParty, type ResolvedCompanyParty } from "../parties/store";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { lockLoanAccount, requireLoanBusinessProfile } from "./account";
import { DirectorLoanError } from "./error";

const PREVIEW_KEY_SALT = "ambial-repayment-preview-salt-v1";
const PREVIEW_KEY_INFO = "ambial-director-loan-repayment-preview-v1";
const DEV_FALLBACK_SECRET = "ambial-dev-repayment-preview-key-not-for-production";

function previewSigningKey(): Buffer {
  const configured = process.env.AMBIAL_SECRET?.trim();
  if (process.env.NODE_ENV === "production") {
    if (!configured || configured.length < 32) {
      throw new Error(
        "AMBIAL_SECRET must contain at least 32 characters to sign repayment previews.",
      );
    }
    return Buffer.from(hkdfSync("sha256", configured, PREVIEW_KEY_SALT, PREVIEW_KEY_INFO, 32));
  }
  const source = configured && configured.length >= 32 ? configured : DEV_FALLBACK_SECRET;
  return Buffer.from(hkdfSync("sha256", source, PREVIEW_KEY_SALT, PREVIEW_KEY_INFO, 32));
}

function signRepaymentPreview(params: {
  companyId: string;
  userId: string;
  transactionId: string;
  evidenceHash: string;
  partyId: string;
  currency: Currency;
  beforeMinorUnits: string;
  reversalCount: number;
}): string {
  return createHmac("sha256", previewSigningKey())
    .update(
      JSON.stringify([
        "director-loan-repayment-preview-v2",
        params.companyId,
        params.userId,
        params.transactionId,
        params.evidenceHash,
        params.partyId,
        params.currency,
        params.beforeMinorUnits,
        params.reversalCount,
      ]),
    )
    .digest("hex");
}

async function readRepaymentReversalCount(
  client: PoolClient,
  companyId: string,
  transactionId: string,
): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM director_loan_repayment_reversal
     WHERE company_id = $1 AND transaction_id = $2`,
    [companyId, transactionId],
  );
  return rows[0]?.count ?? 0;
}

function verifyRepaymentPreview(
  token: string,
  params: Parameters<typeof signRepaymentPreview>[0],
): boolean {
  if (!/^[a-f0-9]{64}$/.test(token)) return false;
  const expected = signRepaymentPreview(params);
  const actualBuf = Buffer.from(token, "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}

type RepaymentTransaction = {
  evidence: SerializedStatementRow;
  evidence_hash: string;
  provider: string;
};

async function repaymentTransaction(
  client: PoolClient,
  companyId: string,
  input: PreviewDirectorLoanRepaymentInput,
  readOnly: boolean,
  syncedProviders?: readonly string[],
) {
  const { rows } = await client.query<RepaymentTransaction>(
    `SELECT evidence, evidence_hash, provider
     FROM statement_transaction
     WHERE company_id = $1 AND id = $2${readOnly ? "" : " FOR UPDATE"}`,
    [companyId, input.transactionId],
  );
  const transaction = rows[0];
  if (!transaction) throw new DirectorLoanError("not-found", t("server.transactionUnavailable"));
  if (transaction.evidence_hash !== input.evidenceHash)
    throw new DirectorLoanError("conflict", t("server.paymentEvidenceChanged"));
  if (!isStatementLoanRepayment(transaction.provider, transaction.evidence, syncedProviders))
    throw new DirectorLoanError("validation", t("server.repaymentPaymentIneligible"));
  return transaction;
}

async function computeRepaymentPreview(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: PreviewDirectorLoanRepaymentInput,
  transaction: RepaymentTransaction,
  party: ResolvedCompanyParty,
  registry: CountryPackRegistry,
  readOnly: boolean,
): Promise<DirectorLoanRepaymentPreview> {
  if (!readOnly) {
    await requireLoanBusinessProfile(client, companyId, registry);
  } else {
    const profileRes = await client.query<{
      country_code: string | null;
      business_type: string | null;
    }>("SELECT country_code, business_type FROM company WHERE id = $1", [companyId]);
    const row = profileRes.rows[0];
    const entity =
      row?.country_code && row?.business_type
        ? registry
            .get(row.country_code.trim().toUpperCase())
            ?.entityTypes.find((e) => e.id === row.business_type)
        : undefined;
    if (!entity?.capabilities.directorLoan) {
      throw new DirectorLoanError("validation", t("server.directorLoanBusinessProfileRequired"));
    }
  }
  const { amount, completedDate } = transaction.evidence;
  if (!readOnly) {
    await lockLoanAccount(client, companyId, party.id, amount.currency);
  }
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
       WHERE a.company_id = $1 AND a.party_id = $2 AND a.currency = $3
       UNION ALL
       SELECT p.expense_date, p.minor_units FROM personal_expense p
       WHERE p.company_id = $1 AND p.party_id = $2 AND p.currency = $3
         AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
       UNION ALL
       SELECT t.completed_date, -r.minor_units FROM active_director_loan_repayment r
       JOIN statement_transaction t ON t.company_id = r.company_id AND t.id = r.transaction_id
       WHERE r.company_id = $1 AND r.party_id = $2 AND r.currency = $3
       UNION ALL
       SELECT o.as_of_date, o.minor_units::numeric FROM company_opening_balance o
       WHERE o.company_id = $1 AND o.account_kind = 'director-loan' AND o.party_id = $2 AND o.currency = $3
       UNION ALL SELECT $4::date, 0::numeric
     ), balances AS (
       SELECT completed_date, sum(sum(minor_units)) OVER (ORDER BY completed_date) AS balance
       FROM movements GROUP BY completed_date
     )
     SELECT (SELECT balance::text FROM balances WHERE completed_date = $4::date) AS before,
       (SELECT min(balance)::text FROM balances WHERE completed_date >= $4::date) AS minimum`,
    [companyId, party.id, amount.currency, completedDate],
  );
  const balance = balances.rows[0];
  if (!balance) throw new Error("Loan balance unavailable.");
  const computed = previewLoanRepayment({
    balanceOnDate: createMoney(BigInt(balance.before), amount.currency),
    lowestBalanceFromDate: createMoney(BigInt(balance.minimum), amount.currency),
    withdrawal: deserializeMoney(amount),
  });
  const reversalCount = await readRepaymentReversalCount(client, companyId, input.transactionId);
  return {
    ...computed,
    partyId: party.id,
    partyName: party.displayName,
    previewToken: signRepaymentPreview({
      companyId,
      userId,
      transactionId: input.transactionId,
      evidenceHash: input.evidenceHash,
      partyId: party.id,
      currency: computed.before.currency,
      beforeMinorUnits: computed.before.minorUnits,
      reversalCount,
    }),
  };
}

export async function previewDirectorLoanRepayment(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: PreviewDirectorLoanRepaymentInput,
  registry: CountryPackRegistry = countryPackRegistry,
  syncedProviders?: readonly string[],
) {
  const transaction = await repaymentTransaction(client, companyId, input, true, syncedProviders);
  const existing = await client.query(
    "SELECT 1 FROM active_director_loan_repayment WHERE company_id = $1 AND transaction_id = $2",
    [companyId, input.transactionId],
  );
  if (existing.rowCount)
    throw new DirectorLoanError("conflict", t("server.paymentAlreadyRepayment"));
  let party: ResolvedCompanyParty;
  try {
    party = await resolveCompanyParty(client, companyId, userId, input.partyId, { readOnly: true });
  } catch (error) {
    if (error instanceof PartyStoreError) {
      throw new DirectorLoanError(error.code, error.message);
    }
    throw error;
  }
  return computeRepaymentPreview(
    client,
    userId,
    companyId,
    input,
    transaction,
    party,
    registry,
    true,
  );
}

export async function recordDirectorLoanRepayment(
  client: PoolClient,
  userId: string,
  companyId: string,
  input: RecordDirectorLoanRepaymentInput,
  registry: CountryPackRegistry = countryPackRegistry,
  syncedProviders?: readonly string[],
): Promise<void> {
  let expectedBefore: ReturnType<typeof deserializeMoney>;
  try {
    expectedBefore = deserializeMoney(input.expectedBefore);
  } catch {
    throw new DirectorLoanError("validation", t("server.loanBalanceReviewRequired"));
  }
  const requestedPartyId = typeof input.partyId === "string" ? input.partyId.trim() : "";
  if (!requestedPartyId) {
    throw new DirectorLoanError("validation", t("server.partyRequired"));
  }
  const lockDate = await readCompanyLockDate(client, companyId);
  const transaction = await repaymentTransaction(client, companyId, input, false, syncedProviders);
  const reversalCount = await readRepaymentReversalCount(client, companyId, input.transactionId);
  const previewToken = typeof input.previewToken === "string" ? input.previewToken.trim() : "";
  if (
    !verifyRepaymentPreview(previewToken, {
      companyId,
      userId,
      transactionId: input.transactionId,
      evidenceHash: input.evidenceHash,
      partyId: requestedPartyId,
      currency: expectedBefore.currency,
      beforeMinorUnits: expectedBefore.minorUnits.toString(),
      reversalCount,
    })
  ) {
    throw new DirectorLoanError("conflict", t("server.loanBalanceChanged"));
  }
  const existing = await client.query<{
    party_id: string;
    approved_by: string;
    evidence_hash: string;
    currency: string;
    expected_before_minor_units: string;
  }>(
    `SELECT party_id, approved_by, evidence_hash, currency, expected_before_minor_units
     FROM active_director_loan_repayment
     WHERE company_id = $1 AND transaction_id = $2`,
    [companyId, input.transactionId],
  );
  const saved = existing.rows[0];
  if (saved) {
    if (
      saved.approved_by === userId &&
      saved.evidence_hash === input.evidenceHash &&
      saved.currency === expectedBefore.currency &&
      saved.expected_before_minor_units === expectedBefore.minorUnits.toString() &&
      saved.party_id === requestedPartyId
    )
      return;
    throw new DirectorLoanError("conflict", t("server.paymentAlreadyRepayment"));
  }
  assertDatesAfterLock(
    lockDate,
    transaction.evidence.completedDate,
    (message) => new DirectorLoanError("conflict", message),
  );
  let party: ResolvedCompanyParty;
  try {
    party = await resolveCompanyParty(client, companyId, userId, requestedPartyId);
  } catch (error) {
    if (error instanceof PartyStoreError) {
      // If a previously reviewed party was archived before confirmation, surface as conflict so UI reloads.
      const archivedCheck = await client.query<{ archived: boolean }>(
        "SELECT archived FROM company_party WHERE company_id = $1 AND id = $2",
        [companyId, requestedPartyId],
      );
      throw new DirectorLoanError(
        archivedCheck.rows[0]?.archived ? "conflict" : error.code,
        error.message,
      );
    }
    throw error;
  }
  const reviewed = await computeRepaymentPreview(
    client,
    userId,
    companyId,
    input,
    transaction,
    party,
    registry,
    false,
  );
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
    `INSERT INTO director_loan_repayment (
       company_id, transaction_id, evidence_hash, currency, minor_units,
       expected_before_minor_units, lender_user_id, party_id, approved_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      companyId,
      input.transactionId,
      input.evidenceHash,
      reviewed.repayment.currency,
      reviewed.repayment.minorUnits,
      reviewed.before.minorUnits,
      party.linkedUserId,
      party.id,
      userId,
    ],
  );
}
