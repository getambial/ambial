import "server-only";

import { randomUUID } from "node:crypto";
import { type Currency, parseMoney } from "@ambial/core/money";
import { isAppCurrency } from "@/lib/currencies";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import { hasCompanyPermission } from "../../lib/company-capabilities";
import type {
  OpeningBalance,
  OpeningBalancesData,
  SaveOpeningBalanceInput,
  SuggestedWalletOpening,
} from "../../lib/opening-balances";
import { companyTransaction } from "../company-transaction";
import { lockLoanAccount, requireLoanBusinessProfile } from "../director-loans/account";
import { DirectorLoanError } from "../director-loans/error";

import { StoreError } from "@/server/store-error";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";

export class OpeningBalanceError extends StoreError {}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "0001-01-01") {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

async function requireUkLtd(client: PoolClient, companyId: string) {
  try {
    await requireLoanBusinessProfile(client, companyId);
  } catch (error) {
    if (error instanceof DirectorLoanError) {
      throw new OpeningBalanceError("validation", t("server.openingDirectorProfileRequired"));
    }
    throw error;
  }
}

type StoredOpeningRow = {
  id: string;
  account_kind: "wallet" | "director-loan";
  provider: string | null;
  account: string | null;
  payer_user_id: string | null;
  currency: Currency;
  minor_units: string;
  as_of_date: string;
};

function mapRow(row: StoredOpeningRow): OpeningBalance {
  const amount = { currency: row.currency, minorUnits: row.minor_units };
  if (row.account_kind === "wallet") {
    return {
      id: row.id,
      accountKind: "wallet",
      provider: row.provider ?? "revolut",
      account: row.account ?? "",
      currency: row.currency,
      amount,
      asOfDate: row.as_of_date,
    };
  }
  return {
    id: row.id,
    accountKind: "director-loan",
    payerUserId: row.payer_user_id ?? "",
    currency: row.currency,
    amount,
    asOfDate: row.as_of_date,
  };
}

async function assertRepaymentsStayCovered(
  client: PoolClient,
  companyId: string,
  payerUserId: string,
  currency: Currency,
) {
  // Verify that no previously confirmed director loan repayment becomes overpaid after changing or deleting the opening balance.
  const check = await client.query<{ violated: boolean }>(
    `WITH repayments AS (
       SELECT t.completed_date FROM active_director_loan_repayment r
       JOIN statement_transaction t ON t.company_id = r.company_id AND t.id = r.transaction_id
       WHERE r.company_id = $1 AND r.lender_user_id = $2 AND r.currency = $3
     ), movements AS (
       SELECT t.completed_date, a.minor_units::numeric AS minor_units FROM active_director_loan_advance a
       JOIN statement_transaction t ON t.company_id = a.company_id AND t.id = a.transaction_id
       WHERE a.company_id = $1 AND a.lender_user_id = $2 AND a.currency = $3
       UNION ALL
       SELECT p.expense_date, p.minor_units::numeric FROM personal_expense p
       WHERE p.company_id = $1 AND p.paid_by = $2 AND p.currency = $3
         AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id)
       UNION ALL
       SELECT t.completed_date, (-r.minor_units)::numeric FROM active_director_loan_repayment r
       JOIN statement_transaction t ON t.company_id = r.company_id AND t.id = r.transaction_id
       WHERE r.company_id = $1 AND r.lender_user_id = $2 AND r.currency = $3
       UNION ALL
       SELECT o.as_of_date, o.minor_units::numeric FROM company_opening_balance o
       WHERE o.company_id = $1 AND o.account_kind = 'director-loan' AND o.payer_user_id = $2 AND o.currency = $3
     ), daily AS (
       SELECT completed_date, sum(minor_units) AS delta FROM movements GROUP BY completed_date
     ), running AS (
       SELECT completed_date, sum(delta) OVER (ORDER BY completed_date) AS balance FROM daily
     )
     SELECT EXISTS (
       SELECT 1 FROM repayments rep
       JOIN running run ON run.completed_date >= rep.completed_date
       WHERE run.balance < 0
     ) AS violated`,
    [companyId, payerUserId, currency],
  );
  if (check.rows[0]?.violated) {
    throw new OpeningBalanceError("conflict", t("server.openingDirectorRepaymentConflict"));
  }
}

export function openingBalanceStore(database: Pool) {
  const scoped = companyTransaction(
    database,
    () => new OpeningBalanceError("not-found", t("server.companyUnavailable")),
  );

  return {
    async loadOpeningBalances(userId: string, companyId: string): Promise<OpeningBalancesData> {
      return scoped(userId, companyId, async (client) => {
        const saved = await client.query<StoredOpeningRow>(
          `SELECT id, account_kind, provider, account, payer_user_id, currency, minor_units::text, as_of_date::text
           FROM company_opening_balance
           WHERE company_id = $1
           ORDER BY account_kind, currency, account, as_of_date`,
          [companyId],
        );
        const walletRows = await client.query<{
          provider: string;
          account: string;
          currency: Currency;
          earliest_date: string;
          implied_opening: string | null;
        }>(
          `WITH wallet_rows AS (
             SELECT provider, account, currency, completed_date, row_number, id, source_file_hash,
               (evidence->'amount'->>'minorUnits')::bigint AS movement,
               (evidence->'balance'->>'minorUnits')::bigint AS balance,
               coalesce((evidence->>'balanceMissing')::boolean, false) AS balance_missing,
               min(completed_date) OVER (PARTITION BY provider, account, currency) AS earliest_date
             FROM statement_transaction
             WHERE company_id = $1
           ),
           statement_wallets AS (
             SELECT provider, account, currency, min(completed_date)::text AS earliest_date,
               CASE WHEN count(DISTINCT source_file_hash) FILTER (WHERE completed_date = earliest_date) = 1
                 AND bool_and(NOT balance_missing) FILTER (WHERE completed_date = earliest_date)
                 THEN ((array_agg(balance - movement ORDER BY completed_date, row_number DESC, id))[1])::text
                 ELSE NULL END AS implied_opening
             FROM wallet_rows
             GROUP BY provider, account, currency
           ),
           dormant_synced AS (
             SELECT DISTINCT ON (o.provider, o.account_name, o.currency)
               o.provider,
               o.account_name AS account,
               o.currency,
               o.observed_date::text AS earliest_date,
               o.balance_minor_units::text AS implied_opening
             FROM bank_account_balance_observation o
             WHERE o.company_id = $1
               AND o.provider IN ('starling', 'enable-banking')
               AND NOT EXISTS (
                 SELECT 1 FROM statement_wallets sw
                 WHERE sw.provider = o.provider AND sw.account = o.account_name AND sw.currency = o.currency
               )
             ORDER BY o.provider, o.account_name, o.currency, o.observed_date DESC, o.observed_at DESC
           )
           SELECT provider, account, currency, earliest_date, implied_opening
           FROM statement_wallets
           UNION ALL
           SELECT provider, account, currency, earliest_date, implied_opening
           FROM dormant_synced
           ORDER BY account, currency`,
          [companyId],
        );
        const wallets: SuggestedWalletOpening[] = walletRows.rows.map((row) => ({
          provider: row.provider,
          account: row.account,
          currency: row.currency,
          earliestDate: row.earliest_date,
          impliedOpening:
            row.implied_opening !== null
              ? { currency: row.currency, minorUnits: row.implied_opening }
              : null,
        }));
        return {
          balances: saved.rows.map(mapRow),
          wallets,
        };
      });
    },

    async saveOpeningBalance(
      userId: string,
      companyId: string,
      input: SaveOpeningBalanceInput,
    ): Promise<OpeningBalance> {
      return scoped(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "settings.manage")) {
          throw new OpeningBalanceError("validation", t("server.insufficientPermission"));
        }
        if (!input || !isAppCurrency(input.currency)) {
          throw new OpeningBalanceError("validation", t("server.openingCurrencyInvalid"));
        }
        if (!validDate(input.asOfDate)) {
          throw new OpeningBalanceError("validation", t("server.openingDateInvalid"));
        }
        let parsed: ReturnType<typeof parseMoney>;
        try {
          parsed = parseMoney(input.amount.trim(), input.currency);
        } catch {
          throw new OpeningBalanceError("validation", t("server.openingAmountInvalid"));
        }

        // Global lock hierarchy: company FOR SHARE -> advisory("director-loan") -> child rows FOR UPDATE.
        const lockDate = await readCompanyLockDate(client, companyId);
        assertDatesAfterLock(
          lockDate,
          input.asOfDate,
          (message) => new OpeningBalanceError("conflict", message),
        );

        if (input.accountKind === "wallet") {
          const provider = input.provider.trim();
          const account = input.account.trim();
          if (!provider || !account) {
            throw new OpeningBalanceError("validation", t("server.openingWalletRequired"));
          }
          const existingWallet = await client.query<{ as_of_date: string }>(
            `SELECT as_of_date::text FROM company_opening_balance
             WHERE company_id = $1 AND account_kind = 'wallet' AND provider = $2 AND account = $3 AND currency = $4
             FOR UPDATE`,
            [companyId, provider, account, input.currency],
          );
          if (existingWallet.rows[0]) {
            assertDatesAfterLock(
              lockDate,
              existingWallet.rows[0].as_of_date,
              (message) => new OpeningBalanceError("conflict", message),
            );
          }
          const upserted = await client.query<StoredOpeningRow>(
            `INSERT INTO company_opening_balance
               (id, company_id, account_kind, provider, account, currency, minor_units, as_of_date, recorded_by)
             VALUES ($1,$2,'wallet',$3,$4,$5,$6,$7::date,$8)
             ON CONFLICT (company_id, provider, account, currency) WHERE account_kind = 'wallet'
             DO UPDATE SET
               minor_units = EXCLUDED.minor_units,
               as_of_date = EXCLUDED.as_of_date,
               recorded_by = EXCLUDED.recorded_by,
               recorded_at = CURRENT_TIMESTAMP
             RETURNING id, account_kind, provider, account, payer_user_id, currency, minor_units::text, as_of_date::text`,
            [
              randomUUID(),
              companyId,
              provider,
              account,
              input.currency,
              parsed.minorUnits.toString(),
              input.asOfDate,
              userId,
            ],
          );
          return mapRow(upserted.rows[0] as StoredOpeningRow);
        }

        await requireUkLtd(client, companyId);
        await lockLoanAccount(client, companyId, userId, input.currency);
        const existingLoan = await client.query<{ as_of_date: string }>(
          `SELECT as_of_date::text FROM company_opening_balance
           WHERE company_id = $1 AND account_kind = 'director-loan' AND payer_user_id = $2 AND currency = $3
           FOR UPDATE`,
          [companyId, userId, input.currency],
        );
        if (existingLoan.rows[0]) {
          assertDatesAfterLock(
            lockDate,
            existingLoan.rows[0].as_of_date,
            (message) => new OpeningBalanceError("conflict", message),
          );
        }
        const upserted = await client.query<StoredOpeningRow>(
          `INSERT INTO company_opening_balance
             (id, company_id, account_kind, payer_user_id, currency, minor_units, as_of_date, recorded_by)
           VALUES ($1,$2,'director-loan',$3,$4,$5,$6::date,$3)
           ON CONFLICT (company_id, payer_user_id, currency) WHERE account_kind = 'director-loan'
           DO UPDATE SET
             minor_units = EXCLUDED.minor_units,
             as_of_date = EXCLUDED.as_of_date,
             recorded_by = EXCLUDED.recorded_by,
             recorded_at = CURRENT_TIMESTAMP
           RETURNING id, account_kind, provider, account, payer_user_id, currency, minor_units::text, as_of_date::text`,
          [
            randomUUID(),
            companyId,
            userId,
            input.currency,
            parsed.minorUnits.toString(),
            input.asOfDate,
          ],
        );
        await assertRepaymentsStayCovered(client, companyId, userId, input.currency);
        return mapRow(upserted.rows[0] as StoredOpeningRow);
      });
    },

    async deleteOpeningBalance(userId: string, companyId: string, id: string): Promise<void> {
      return scoped(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "settings.manage")) {
          throw new OpeningBalanceError("validation", t("server.insufficientPermission"));
        }
        // Global lock hierarchy: company FOR SHARE -> advisory("director-loan") -> child rows FOR UPDATE.
        const lockDate = await readCompanyLockDate(client, companyId);
        const peek = await client.query<{
          account_kind: "wallet" | "director-loan";
          payer_user_id: string | null;
          currency: Currency;
        }>(
          "SELECT account_kind, payer_user_id, currency FROM company_opening_balance WHERE company_id = $1 AND id = $2",
          [companyId, id],
        );
        const target = peek.rows[0];
        if (!target) {
          throw new OpeningBalanceError("not-found", t("server.openingNotFound"));
        }
        if (target.account_kind === "director-loan") {
          await requireUkLtd(client, companyId);
        }
        if (target.account_kind === "director-loan" && target.payer_user_id) {
          await lockLoanAccount(client, companyId, target.payer_user_id, target.currency);
        }
        const existing = await client.query<{
          account_kind: "wallet" | "director-loan";
          payer_user_id: string | null;
          currency: Currency;
          as_of_date: string;
        }>(
          "SELECT account_kind, payer_user_id, currency, as_of_date::text FROM company_opening_balance WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, id],
        );
        const row = existing.rows[0];
        if (!row) {
          throw new OpeningBalanceError("not-found", t("server.openingNotFound"));
        }
        assertDatesAfterLock(
          lockDate,
          row.as_of_date,
          (message) => new OpeningBalanceError("conflict", message),
        );
        await client.query(
          "DELETE FROM company_opening_balance WHERE company_id = $1 AND id = $2",
          [companyId, id],
        );
        if (row.account_kind === "director-loan" && row.payer_user_id) {
          await assertRepaymentsStayCovered(client, companyId, row.payer_user_id, row.currency);
        }
      });
    },
  };
}
