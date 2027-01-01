import "server-only";

import { createHash } from "node:crypto";
import { type Currency, isCurrency } from "@ambial/core/money";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import { formatDate } from "../../lib/format";
import type { CompanyWallet, LinkWalletSourceInput, WalletSourceRef } from "../../lib/wallets";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { readCompanyLockDate } from "../period-locks/store";
import { StoreError } from "../store-error";

export class WalletStoreError extends StoreError {}

const PROVIDER_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function isValidWalletProvider(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 64 && PROVIDER_SLUG.test(value)
  );
}

function defaultWalletId(
  companyId: string,
  provider: string,
  accountName: string,
  currency: Currency,
): string {
  // Matches migration 0041 deterministic backfill IDs so concurrent imports for the same
  // source converge on one wallet row without deadlocks or duplicate wallets.
  const digest = createHash("md5")
    .update(`${companyId}\x1f${provider}\x1f${accountName}\x1f${currency}`)
    .digest("hex");
  return `wal_${digest}`;
}

/**
 * Ensures `(companyId, provider, accountName, currency)` is mapped to a durable `wallet` row and
 * returns its `wallet_id`. Preserves any existing manual link (never relinks an already mapped
 * source back to its default wallet).
 */
export async function ensureWalletSource(
  client: PoolClient,
  companyId: string,
  source: { provider: string; accountName: string; currency: Currency },
): Promise<string> {
  const provider = source.provider.trim();
  const accountName = source.accountName.trim();
  const currency = source.currency;
  if (!isValidWalletProvider(provider) || !accountName || !isCurrency(currency)) {
    throw new WalletStoreError("validation", "Wallet source details are invalid.");
  }

  const existing = await client.query<{ wallet_id: string }>(
    `SELECT wallet_id
     FROM wallet_source
     WHERE company_id = $1 AND provider = $2 AND account_name = $3 AND currency = $4`,
    [companyId, provider, accountName, currency],
  );
  if (existing.rows[0]) {
    return existing.rows[0].wallet_id;
  }

  const candidateId = defaultWalletId(companyId, provider, accountName, currency);
  const displayName = accountName.slice(0, 120);
  await client.query(
    `INSERT INTO wallet (id, company_id, name, currency)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
    [candidateId, companyId, displayName, currency],
  );
  await client.query(
    `INSERT INTO wallet_source (company_id, wallet_id, provider, account_name, currency)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id, provider, account_name, currency) DO NOTHING`,
    [companyId, candidateId, provider, accountName, currency],
  );

  const resolved = await client.query<{ wallet_id: string }>(
    `SELECT wallet_id
     FROM wallet_source
     WHERE company_id = $1 AND provider = $2 AND account_name = $3 AND currency = $4`,
    [companyId, provider, accountName, currency],
  );
  const walletId = resolved.rows[0]?.wallet_id;
  if (!walletId) {
    throw new WalletStoreError("conflict", "Could not resolve wallet identity.");
  }
  return walletId;
}

async function queryCompanyWallets(
  client: PoolClient,
  companyId: string,
  walletId?: string,
): Promise<CompanyWallet[]> {
  const walletRes = await client.query<{
    id: string;
    name: string;
    currency: Currency;
    archived: boolean;
  }>(
    `SELECT id, name, currency, archived
     FROM wallet
     WHERE company_id = $1 ${walletId ? "AND id = $2" : ""}
     ORDER BY archived, name, currency, id`,
    walletId ? [companyId, walletId] : [companyId],
  );
  if (!walletRes.rows.length) return [];

  const sourceRes = await client.query<{
    wallet_id: string;
    provider: string;
    account_name: string;
    currency: Currency;
  }>(
    `SELECT wallet_id, provider, account_name, currency
     FROM wallet_source
     WHERE company_id = $1 ${walletId ? "AND wallet_id = $2" : ""}
     ORDER BY created_at, provider, account_name`,
    walletId ? [companyId, walletId] : [companyId],
  );
  const sourcesByWallet = new Map<string, WalletSourceRef[]>();
  for (const row of sourceRes.rows) {
    const list = sourcesByWallet.get(row.wallet_id) ?? [];
    list.push({
      provider: row.provider,
      accountName: row.account_name,
      currency: row.currency,
    });
    sourcesByWallet.set(row.wallet_id, list);
  }
  return walletRes.rows.map((row) => ({
    id: row.id,
    name: row.name,
    currency: row.currency,
    archived: row.archived,
    sources: sourcesByWallet.get(row.id) ?? [],
  }));
}

export function walletStore(database: Pool) {
  const unavailable = () => new WalletStoreError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new WalletStoreError("validation", t("server.insufficientPermission"));
  const readOnly = companyReadOnly(database, unavailable);
  const write = companyWrite(database, unavailable, forbidden);

  return {
    async listWallets(userId: string, companyId: string): Promise<CompanyWallet[]> {
      return readOnly(userId, companyId, (client) => queryCompanyWallets(client, companyId));
    },

    async renameWallet(
      userId: string,
      companyId: string,
      walletId: string,
      rawName: string,
    ): Promise<CompanyWallet> {
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (!name || name.length > 120) {
        throw new WalletStoreError(
          "validation",
          "Wallet name must be between 1 and 120 characters.",
        );
      }
      return write(userId, companyId, "settings.manage", async (client) => {
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const updated = await client.query<{ id: string }>(
          `UPDATE wallet
           SET name = $3, updated_at = CURRENT_TIMESTAMP
           WHERE company_id = $1 AND id = $2
           RETURNING id`,
          [companyId, walletId, name],
        );
        if (!updated.rowCount) {
          throw new WalletStoreError("not-found", "Wallet not found.");
        }
        const wallets = await queryCompanyWallets(client, companyId, walletId);
        const wallet = wallets[0];
        if (!wallet) throw new WalletStoreError("not-found", "Wallet not found.");
        return wallet;
      });
    },

    /**
     * Links an existing or newly declared `(provider, accountName, currency)` source into an
     * existing company wallet so switching a bank account between CSV imports and live connectors
     * preserves transaction history, opening balances, and Balance Sheet cash continuity.
     */
    async linkWalletSource(
      userId: string,
      companyId: string,
      input: LinkWalletSourceInput,
    ): Promise<CompanyWallet> {
      const targetWalletId =
        typeof input?.targetWalletId === "string" ? input.targetWalletId.trim() : "";
      const provider = typeof input?.provider === "string" ? input.provider.trim() : "";
      const accountName = typeof input?.accountName === "string" ? input.accountName.trim() : "";
      const currency = input?.currency;
      if (
        !targetWalletId ||
        !isValidWalletProvider(provider) ||
        !accountName ||
        !isCurrency(currency)
      ) {
        throw new WalletStoreError("validation", "Wallet link details are invalid.");
      }

      return write(userId, companyId, "settings.manage", async (client) => {
        // Lock company at Level 3 (same slot as opening-balance mutations) to prevent concurrent
        // opening-balance creation while checking/relinking wallet sources.
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);

        const targetRes = await client.query<{
          id: string;
          currency: Currency;
          archived: boolean;
        }>(
          `SELECT id, currency, archived
           FROM wallet
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [companyId, targetWalletId],
        );
        const target = targetRes.rows[0];
        if (!target) {
          throw new WalletStoreError("not-found", "Target wallet not found.");
        }
        if (target.archived) {
          throw new WalletStoreError("validation", "Cannot link a source into an archived wallet.");
        }
        if (target.currency !== currency) {
          throw new WalletStoreError(
            "conflict",
            `Cannot link a ${currency} account into a ${target.currency} wallet.`,
          );
        }

        const previousWalletId = await ensureWalletSource(client, companyId, {
          provider,
          accountName,
          currency,
        });
        if (previousWalletId === targetWalletId) {
          const wallets = await queryCompanyWallets(client, companyId, targetWalletId);
          const wallet = wallets[0];
          if (!wallet) throw new WalletStoreError("not-found", "Target wallet not found.");
          return wallet;
        }

        const expectedSourceWalletId =
          typeof input.expectedSourceWalletId === "string"
            ? input.expectedSourceWalletId.trim()
            : undefined;
        if (expectedSourceWalletId !== undefined && previousWalletId !== expectedSourceWalletId) {
          throw new WalletStoreError(
            "conflict",
            "This account's wallet link changed while you were reviewing it. Refresh and try again.",
          );
        }

        // Reject splitting a source out of an already-merged multi-source wallet so a stale link
        // request cannot silently tear apart two sources that were just merged.
        const sourceWalletCountRes = await client.query<{ count: number }>(
          `SELECT count(*)::integer AS count
           FROM wallet_source
           WHERE company_id = $1 AND wallet_id = $2`,
          [companyId, previousWalletId],
        );
        if ((sourceWalletCountRes.rows[0]?.count ?? 0) > 1) {
          throw new WalletStoreError(
            "conflict",
            "This account is already linked with other sources in its current wallet. Refresh and review before relinking.",
          );
        }

        // Protect locked accounting periods: relinking wallets with transactions, openings, or
        // balance observations on or before the lock date can alter locked cash/overdraft reports.
        const lockDate = await readCompanyLockDate(client, companyId);
        if (lockDate) {
          const lockedRes = await client.query<{ earliest: string | null }>(
            `SELECT min(d)::text AS earliest FROM (
               SELECT t.completed_date AS d
               FROM statement_transaction t
               JOIN wallet_source ws
                 ON ws.company_id = t.company_id
                AND ws.provider = t.provider
                AND ws.account_name = t.account
                AND ws.currency = t.currency
               WHERE t.company_id = $1
                 AND t.completed_date <= $2::date
                 AND (ws.wallet_id = $3 OR (t.provider = $4 AND t.account = $5 AND t.currency = $6))
               UNION ALL
               SELECT o.as_of_date AS d
               FROM company_opening_balance o
               JOIN wallet_source ws
                 ON ws.company_id = o.company_id
                AND ws.provider = o.provider
                AND ws.account_name = o.account
                AND ws.currency = o.currency
               WHERE o.company_id = $1
                 AND o.account_kind = 'wallet'
                 AND o.as_of_date <= $2::date
                 AND (ws.wallet_id = $3 OR (o.provider = $4 AND o.account = $5 AND o.currency = $6))
               UNION ALL
               SELECT obs.observed_date AS d
               FROM bank_account_balance_observation obs
               JOIN wallet_source ws
                 ON ws.company_id = obs.company_id
                AND ws.provider = obs.provider
                AND ws.account_name = obs.account_name
                AND ws.currency = obs.currency
               WHERE obs.company_id = $1
                 AND obs.observed_date <= $2::date
                 AND (ws.wallet_id = $3 OR (obs.provider = $4 AND obs.account_name = $5 AND obs.currency = $6))
             ) affected`,
            [companyId, lockDate, targetWalletId, provider, accountName, currency],
          );
          const earliestLocked = lockedRes.rows[0]?.earliest;
          if (earliestLocked) {
            throw new WalletStoreError(
              "conflict",
              t("server.periodLocked", {
                date: formatDate(earliestLocked),
                lockDate: formatDate(lockDate),
              }),
            );
          }
        }

        // Reject linking sources whose imported transaction date ranges overlap any source in
        // the target wallet so CSV and live feed movements covering the same period cannot double-book.
        const sourceRange = await client.query<{
          min_date: string | null;
          max_date: string | null;
        }>(
          `SELECT min(completed_date)::text AS min_date, max(completed_date)::text AS max_date
           FROM statement_transaction
           WHERE company_id = $1 AND provider = $2 AND account = $3 AND currency = $4`,
          [companyId, provider, accountName, currency],
        );
        const sMin = sourceRange.rows[0]?.min_date;
        const sMax = sourceRange.rows[0]?.max_date;
        if (sMin && sMax) {
          const targetOverlap = await client.query<{ min_date: string; max_date: string }>(
            `SELECT min(t.completed_date)::text AS min_date, max(t.completed_date)::text AS max_date
             FROM statement_transaction t
             JOIN wallet_source ws
               ON ws.company_id = t.company_id
              AND ws.provider = t.provider
              AND ws.account_name = t.account
              AND ws.currency = t.currency
             WHERE t.company_id = $1 AND ws.wallet_id = $2
             GROUP BY t.provider, t.account, t.currency
             HAVING min(t.completed_date) <= $4::date AND $3::date <= max(t.completed_date)
             LIMIT 1`,
            [companyId, targetWalletId, sMin, sMax],
          );
          if (targetOverlap.rowCount) {
            throw new WalletStoreError(
              "conflict",
              "Cannot link these accounts because their transaction dates overlap. Ensure the historical statement ends before the connected feed begins.",
            );
          }
        }

        // Reject linking if BOTH the target wallet and the source being moved already carry
        // distinct opening balances, so a single wallet never ends up with conflicting openings.
        const [targetOpenings, sourceOpenings] = await Promise.all([
          client.query<{ id: string }>(
            `SELECT o.id
             FROM company_opening_balance o
             JOIN wallet_source ws
               ON ws.company_id = o.company_id
              AND ws.provider = o.provider
              AND ws.account_name = o.account
              AND ws.currency = o.currency
             WHERE o.company_id = $1
               AND o.account_kind = 'wallet'
               AND ws.wallet_id = $2`,
            [companyId, targetWalletId],
          ),
          client.query<{ id: string }>(
            `SELECT id
             FROM company_opening_balance
             WHERE company_id = $1
               AND account_kind = 'wallet'
               AND provider = $2
               AND account = $3
               AND currency = $4`,
            [companyId, provider, accountName, currency],
          ),
        ]);
        if (targetOpenings.rowCount && sourceOpenings.rowCount) {
          throw new WalletStoreError(
            "conflict",
            "Both accounts already have an opening balance. Remove one before linking them into the same wallet.",
          );
        }

        await client.query(
          `UPDATE wallet_source
           SET wallet_id = $5
           WHERE company_id = $1 AND provider = $2 AND account_name = $3 AND currency = $4`,
          [companyId, provider, accountName, currency, targetWalletId],
        );

        // If moving this source transferred an opening balance onto the target wallet, bump both
        // the opening balance revision and the company opening-balance snapshot version so any
        // stale deletion or edit tab holding the old revision fails closed with a conflict.
        if (sourceOpenings.rowCount && sourceOpenings.rows[0]) {
          await client.query(
            `UPDATE company_opening_balance
             SET revision = revision + 1
             WHERE company_id = $1 AND id = $2`,
            [companyId, sourceOpenings.rows[0].id],
          );
          await client.query(
            `UPDATE company
             SET opening_balance_version = opening_balance_version + 1
             WHERE id = $1`,
            [companyId],
          );
        }

        // Clean up the superseded wallet row if no other sources still point to it.
        await client.query(
          `DELETE FROM wallet
           WHERE company_id = $1 AND id = $2
             AND NOT EXISTS (
               SELECT 1 FROM wallet_source ws
               WHERE ws.company_id = $1 AND ws.wallet_id = $2
             )`,
          [companyId, previousWalletId],
        );

        const wallets = await queryCompanyWallets(client, companyId, targetWalletId);
        const wallet = wallets[0];
        if (!wallet) throw new WalletStoreError("not-found", "Target wallet not found.");
        return wallet;
      });
    },
  };
}
