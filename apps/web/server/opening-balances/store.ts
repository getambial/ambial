import "server-only";

import { randomUUID } from "node:crypto";
import { type Currency, isCurrency, parseMoney } from "@ambial/core/money";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import type {
  OpeningBalance,
  OpeningBalancesData,
  SaveOpeningBalanceInput,
  SuggestedWalletOpening,
} from "../../lib/opening-balances";
import { syncedBankProvidersFromRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap } from "../bank-sync/types";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { lockLoanAccount, requireLoanBusinessProfile } from "../director-loans/account";
import { DirectorLoanError } from "../director-loans/error";
import { MAX_NEW_RECEIPT_KEY_LENGTH, normalizeTrimmedIdempotencyKey } from "../idempotency-key";
import { PartyStoreError, resolveCompanyParty } from "../parties/store";
import { assertDatesAfterLock, readCompanyLockDate } from "../period-locks/store";
import { StoreError } from "@/server/store-error";
import { ensureWalletSource, isValidWalletProvider } from "../wallets/store";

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
  wallet_id?: string | null;
  account_kind: "wallet" | "director-loan";
  provider: string | null;
  account: string | null;
  payer_user_id: string | null;
  party_id: string | null;
  party_name?: string | null;
  currency: Currency;
  minor_units: string;
  as_of_date: string;
  revision: number;
};

function mapRow(row: StoredOpeningRow, snapshotVersion?: number): OpeningBalance {
  const amount = { currency: row.currency, minorUnits: row.minor_units };
  const versionField = snapshotVersion !== undefined ? { snapshotVersion } : {};
  if (row.account_kind === "wallet") {
    return {
      id: row.id,
      ...(row.wallet_id ? { walletId: row.wallet_id } : {}),
      accountKind: "wallet",
      provider: row.provider ?? "revolut",
      account: row.account ?? "",
      currency: row.currency,
      amount,
      asOfDate: row.as_of_date,
      revision: row.revision,
      ...versionField,
    };
  }
  if (!row.party_id) {
    throw new Error("Director loan opening balance is missing party_id.");
  }
  return {
    id: row.id,
    accountKind: "director-loan",
    payerUserId: row.payer_user_id,
    partyId: row.party_id,
    ...(row.party_name ? { partyName: row.party_name } : {}),
    currency: row.currency,
    amount,
    asOfDate: row.as_of_date,
    revision: row.revision,
    ...versionField,
  };
}

async function assertRepaymentsStayCovered(
  client: PoolClient,
  companyId: string,
  partyId: string,
  currency: Currency,
) {
  // Verify that no previously confirmed director loan repayment becomes overpaid after changing or deleting the opening balance.
  const check = await client.query<{ violated: boolean }>(
    `WITH repayments AS (
       SELECT t.completed_date FROM active_director_loan_repayment r
       JOIN statement_transaction t ON t.company_id = r.company_id AND t.id = r.transaction_id
       WHERE r.company_id = $1 AND r.party_id = $2 AND r.currency = $3
     ), movements AS (
       SELECT t.completed_date, a.minor_units::numeric AS minor_units FROM active_director_loan_advance a
       JOIN statement_transaction t ON t.company_id = a.company_id AND t.id = a.transaction_id
       WHERE a.company_id = $1 AND a.party_id = $2 AND a.currency = $3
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
       JOIN running run ON run.completed_date >= rep.completed_date
       WHERE run.balance < 0
     ) AS violated`,
    [companyId, partyId, currency],
  );
  if (check.rows[0]?.violated) {
    throw new OpeningBalanceError("conflict", t("server.openingDirectorRepaymentConflict"));
  }
}

export function openingBalanceStore(database: Pool, registry?: BankConnectorRegistryMap) {
  const syncedProviders = syncedBankProvidersFromRegistry(registry);
  const unavailable = () => new OpeningBalanceError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new OpeningBalanceError("validation", t("server.insufficientPermission"));
  const translateError = (error: unknown) =>
    error instanceof PartyStoreError ? new OpeningBalanceError(error.code, error.message) : error;
  const readOnly = companyReadOnly(database, unavailable, translateError);
  const write = companyWrite(database, unavailable, forbidden, translateError);

  return {
    async loadOpeningBalances(userId: string, companyId: string): Promise<OpeningBalancesData> {
      return readOnly(userId, companyId, async (client) => {
        // Read company.opening_balance_version and all opening balances in ONE single SQL query
        // so snapshotVersion and balances always reflect the exact same MVCC snapshot.
        const saved = await client.query<
          Partial<StoredOpeningRow> & { opening_balance_version: number }
        >(
          `SELECT c.opening_balance_version,
                  o.id, ws.wallet_id, o.account_kind, o.provider,
                  coalesce(w.name, o.account) AS account,
                  o.payer_user_id,
                  o.party_id, cp.display_name AS party_name,
                  o.currency, o.minor_units::text, o.as_of_date::text, o.revision
           FROM company c
           LEFT JOIN company_opening_balance o ON o.company_id = c.id
           LEFT JOIN wallet_source ws
             ON o.account_kind = 'wallet'
            AND ws.company_id = o.company_id
            AND ws.provider = o.provider
            AND ws.account_name = o.account
            AND ws.currency = o.currency
           LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
           LEFT JOIN company_party cp ON cp.company_id = o.company_id AND cp.id = o.party_id
           WHERE c.id = $1
           ORDER BY o.account_kind, o.currency, coalesce(w.name, o.account), o.as_of_date`,
          [companyId],
        );
        const snapshotVersion = saved.rows[0]?.opening_balance_version ?? 0;
        const storedRows = saved.rows.filter(
          (
            row,
          ): row is StoredOpeningRow & {
            opening_balance_version: number;
          } => Boolean(row.id),
        );
        const walletRows = await client.query<{
          wallet_id: string | null;
          provider: string;
          account: string;
          currency: Currency;
          earliest_date: string;
          implied_opening: string | null;
        }>(
          `WITH wallet_rows AS (
             SELECT t.provider, t.account, t.currency, t.completed_date, t.row_number, t.id, t.source_file_hash,
               coalesce(ws.wallet_id, 'raw:' || t.provider || ':' || t.account || ':' || t.currency) AS wallet_key,
               ws.wallet_id,
               w.name AS wallet_name,
               (t.evidence->'amount'->>'minorUnits')::numeric AS movement,
               (t.evidence->'balance'->>'minorUnits')::numeric AS balance,
               coalesce((t.evidence->>'balanceMissing')::boolean, false) AS balance_missing,
               min(t.completed_date) OVER (
                 PARTITION BY coalesce(ws.wallet_id, 'raw:' || t.provider || ':' || t.account || ':' || t.currency)
               ) AS earliest_date
             FROM statement_transaction t
             LEFT JOIN wallet_source ws
               ON ws.company_id = t.company_id
              AND ws.provider = t.provider
              AND ws.account_name = t.account
              AND ws.currency = t.currency
             LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
             WHERE t.company_id = $1
           ),
           statement_wallets AS (
             SELECT wallet_key,
               max(wallet_id) AS wallet_id,
               (array_agg(provider ORDER BY completed_date, row_number DESC, id))[1] AS provider,
               coalesce(max(wallet_name), (array_agg(account ORDER BY completed_date, row_number DESC, id))[1]) AS account,
               currency,
               min(completed_date)::text AS earliest_date,
               CASE WHEN count(DISTINCT source_file_hash) FILTER (WHERE completed_date = earliest_date) = 1
                 AND bool_and(NOT balance_missing) FILTER (WHERE completed_date = earliest_date)
                 THEN ((array_agg(balance - movement ORDER BY completed_date, row_number DESC, id))[1])::text
                 ELSE NULL END AS implied_opening
             FROM wallet_rows
             GROUP BY wallet_key, currency
           ),
           dormant_synced AS (
             SELECT DISTINCT ON (coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency))
               coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency) AS wallet_key,
               ws.wallet_id,
               o.provider,
               coalesce(w.name, o.account_name) AS account,
               o.currency,
               o.observed_date::text AS earliest_date,
               o.balance_minor_units::text AS implied_opening
             FROM bank_account_balance_observation o
             LEFT JOIN wallet_source ws
               ON ws.company_id = o.company_id
              AND ws.provider = o.provider
              AND ws.account_name = o.account_name
              AND ws.currency = o.currency
             LEFT JOIN wallet w ON w.company_id = ws.company_id AND w.id = ws.wallet_id
             WHERE o.company_id = $1
               AND o.provider = ANY($2::text[])
               AND NOT EXISTS (
                 SELECT 1 FROM statement_wallets sw
                 WHERE sw.wallet_key = coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency)
                   AND sw.currency = o.currency
               )
             ORDER BY coalesce(ws.wallet_id, 'raw:' || o.provider || ':' || o.account_name || ':' || o.currency),
                      o.observed_date DESC, o.observed_at DESC
           )
           SELECT wallet_id, provider, account, currency, earliest_date, implied_opening
           FROM statement_wallets
           UNION ALL
           SELECT wallet_id, provider, account, currency, earliest_date, implied_opening
           FROM dormant_synced
           ORDER BY account, currency`,
          [companyId, syncedProviders],
        );
        const sourceRows = await client.query<{
          wallet_id: string;
          provider: string;
          account_name: string;
        }>(
          `SELECT wallet_id, provider, account_name
           FROM wallet_source
           WHERE company_id = $1
           ORDER BY created_at, provider, account_name`,
          [companyId],
        );
        const sourcesByWallet = new Map<string, Array<{ provider: string; account: string }>>();
        for (const src of sourceRows.rows) {
          const list = sourcesByWallet.get(src.wallet_id) ?? [];
          list.push({ provider: src.provider, account: src.account_name });
          sourcesByWallet.set(src.wallet_id, list);
        }
        const wallets: SuggestedWalletOpening[] = walletRows.rows.map((row) => {
          const sources = row.wallet_id ? sourcesByWallet.get(row.wallet_id) : undefined;
          return {
            ...(row.wallet_id ? { walletId: row.wallet_id } : {}),
            provider: row.provider,
            account: row.account,
            currency: row.currency,
            earliestDate: row.earliest_date,
            impliedOpening:
              row.implied_opening !== null
                ? { currency: row.currency, minorUnits: row.implied_opening }
                : null,
            ...(sources && sources.length > 0 ? { sources } : {}),
          };
        });
        // Include any saved wallet opening balances without corresponding statement or feed rows
        // (including preserved pre-0041 legacy non-slug providers) so they remain editable/removable in Settings.
        for (const row of storedRows) {
          if (row.account_kind !== "wallet") continue;
          const provider = row.provider ?? "revolut";
          const account = row.account ?? "";
          const alreadyListed = wallets.some((wallet) =>
            row.wallet_id && wallet.walletId
              ? wallet.walletId === row.wallet_id
              : !row.wallet_id &&
                !wallet.walletId &&
                wallet.provider === provider &&
                wallet.account === account &&
                wallet.currency === row.currency,
          );
          if (!alreadyListed) {
            const sources = row.wallet_id ? sourcesByWallet.get(row.wallet_id) : undefined;
            wallets.push({
              ...(row.wallet_id ? { walletId: row.wallet_id } : {}),
              provider,
              account,
              currency: row.currency,
              earliestDate: row.as_of_date,
              impliedOpening: null,
              ...(sources && sources.length > 0 ? { sources } : {}),
            });
          }
        }
        wallets.sort(
          (a, b) => a.account.localeCompare(b.account) || a.currency.localeCompare(b.currency),
        );
        return {
          balances: storedRows.map((row) => mapRow(row)),
          wallets,
          snapshotVersion,
        };
      });
    },

    async saveOpeningBalance(
      userId: string,
      companyId: string,
      input: SaveOpeningBalanceInput,
    ): Promise<OpeningBalance> {
      return write(userId, companyId, "settings.manage", async (client) => {
        if (!input || (input.accountKind !== "wallet" && input.accountKind !== "director-loan")) {
          throw new OpeningBalanceError("validation", t("server.openingAccountKindInvalid"));
        }
        if (!isCurrency(input.currency)) {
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

        const hasExpectedId = input.expectedId !== undefined && input.expectedId !== null;
        const hasExpectedRevision =
          input.expectedRevision !== undefined && input.expectedRevision !== null;
        if (hasExpectedId !== hasExpectedRevision) {
          throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
        }
        const expectedId = hasExpectedId
          ? typeof input.expectedId === "string"
            ? input.expectedId.trim()
            : ""
          : null;
        const expectedRevision =
          hasExpectedRevision && typeof input.expectedRevision === "number"
            ? input.expectedRevision
            : null;
        if (
          hasExpectedId &&
          (!expectedId ||
            expectedRevision === null ||
            !Number.isInteger(expectedRevision) ||
            expectedRevision < 1)
        ) {
          throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
        }

        const operationId = normalizeTrimmedIdempotencyKey(
          input.operationId,
          MAX_NEW_RECEIPT_KEY_LENGTH,
        );
        if (!operationId) {
          throw new OpeningBalanceError("validation", t("server.openingOperationRequired"));
        }

        const resolveDurableOperationReceipt = async (
          fingerprint: string,
          current: StoredOpeningRow | undefined,
          expectedWalletId?: string,
        ): Promise<{ row: StoredOpeningRow; snapshotVersion: number } | null> => {
          const prior = await client.query<{
            matches: boolean;
            balance_id: string;
            resulting_revision: number;
            snapshot_version: number;
          }>(
            `SELECT request_fingerprint = $4::jsonb AS matches, balance_id, resulting_revision, snapshot_version
             FROM company_opening_balance_operation
             WHERE company_id = $1 AND recorded_by = $2 AND operation_id = $3`,
            [companyId, userId, operationId, fingerprint],
          );
          const receipt = prior.rows[0];
          if (!receipt) return null;
          if (receipt.matches) {
            let liveRow = current;
            if (!liveRow) {
              const refreshed = await client.query<StoredOpeningRow>(
                `SELECT o.id, ws.wallet_id, o.account_kind, o.provider, o.account, o.payer_user_id,
                        o.party_id, o.currency, o.minor_units::text, o.as_of_date::text, o.revision
                 FROM company_opening_balance o
                 LEFT JOIN wallet_source ws
                   ON o.account_kind = 'wallet'
                  AND ws.company_id = o.company_id
                  AND ws.provider = o.provider
                  AND ws.account_name = o.account
                  AND ws.currency = o.currency
                 WHERE o.company_id = $1 AND o.id = $2
                 FOR SHARE OF o`,
                [companyId, receipt.balance_id],
              );
              liveRow = refreshed.rows[0];
            }
            if (
              liveRow &&
              liveRow.id === receipt.balance_id &&
              liveRow.revision === receipt.resulting_revision &&
              (!expectedWalletId || liveRow.wallet_id === expectedWalletId)
            ) {
              return { row: liveRow, snapshotVersion: receipt.snapshot_version };
            }
          }
          // Operation was already completed with different inputs or its row was later updated/deleted.
          throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
        };

        const bumpSnapshotVersion = async (): Promise<number> => {
          const bumped = await client.query<{ opening_balance_version: number }>(
            `UPDATE company
             SET opening_balance_version = opening_balance_version + 1
             WHERE id = $1
             RETURNING opening_balance_version`,
            [companyId],
          );
          return bumped.rows[0]?.opening_balance_version ?? 0;
        };

        const recordDurableOperationReceipt = async (
          fingerprint: string,
          savedRow: StoredOpeningRow,
          snapshotVersion: number,
        ): Promise<void> => {
          const inserted = await client.query(
            `INSERT INTO company_opening_balance_operation
               (company_id, recorded_by, operation_id, request_fingerprint, balance_id, resulting_revision, snapshot_version)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
             ON CONFLICT DO NOTHING
             RETURNING operation_id`,
            [
              companyId,
              userId,
              operationId,
              fingerprint,
              savedRow.id,
              savedRow.revision,
              snapshotVersion,
            ],
          );
          if (!inserted.rowCount) {
            throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
          }
        };

        // Global lock hierarchy: company FOR UPDATE (Level 3) -> advisory("director-loan") -> child rows FOR UPDATE.
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const lockDate = await readCompanyLockDate(client, companyId);

        if (input.accountKind === "wallet") {
          const requestedWalletId =
            typeof input.walletId === "string" && input.walletId.trim()
              ? input.walletId.trim()
              : null;
          let walletId: string | null = null;
          let provider: string;
          let account: string;
          let legacyExistingRow: StoredOpeningRow | undefined;

          if (requestedWalletId) {
            const walletRes = await client.query<{
              id: string;
              currency: Currency;
              provider: string;
              account_name: string;
            }>(
              `SELECT w.id, w.currency, ws.provider, ws.account_name
               FROM wallet w
               JOIN wallet_source ws
                 ON ws.company_id = w.company_id AND ws.wallet_id = w.id
               WHERE w.company_id = $1 AND w.id = $2
               ORDER BY ws.created_at, ws.provider, ws.account_name
               LIMIT 1`,
              [companyId, requestedWalletId],
            );
            const resolved = walletRes.rows[0];
            if (!resolved) {
              throw new OpeningBalanceError("validation", t("server.openingWalletRequired"));
            }
            if (resolved.currency !== input.currency) {
              throw new OpeningBalanceError("validation", t("server.openingCurrencyInvalid"));
            }
            walletId = resolved.id;
            provider = resolved.provider;
            account = resolved.account_name;
          } else {
            provider = input.provider.trim();
            account = input.account.trim();
            if (!provider || !account) {
              throw new OpeningBalanceError("validation", t("server.openingWalletRequired"));
            }
            if (isValidWalletProvider(provider)) {
              walletId = await ensureWalletSource(client, companyId, {
                provider,
                accountName: account,
                currency: input.currency,
              });
            } else {
              // Preserve correction and idempotent-retry support for pre-0041 opening balances
              // carrying legacy non-slug provider labels, while still rejecting new invalid slugs.
              const legacyRes = await client.query<StoredOpeningRow>(
                `SELECT id, NULL::text AS wallet_id, account_kind, provider, account, payer_user_id,
                        party_id, currency, minor_units::text, as_of_date::text, revision
                 FROM company_opening_balance
                 WHERE company_id = $1
                   AND account_kind = 'wallet'
                   AND provider = $2
                   AND account = $3
                   AND currency = $4
                 FOR UPDATE`,
                [companyId, provider, account, input.currency],
              );
              legacyExistingRow = legacyRes.rows[0];
              if (!legacyExistingRow) {
                throw new OpeningBalanceError("validation", t("server.openingWalletRequired"));
              }
            }
          }

          const walletFingerprint = walletId
            ? JSON.stringify({
                accountKind: "wallet",
                walletId,
                currency: input.currency,
                minorUnits: parsed.minorUnits.toString(),
                asOfDate: input.asOfDate,
                expectedId,
                expectedRevision,
              })
            : JSON.stringify({
                accountKind: "wallet",
                provider,
                account,
                currency: input.currency,
                minorUnits: parsed.minorUnits.toString(),
                asOfDate: input.asOfDate,
                expectedId,
                expectedRevision,
              });
          let currentWallet: StoredOpeningRow | undefined = legacyExistingRow;
          if (walletId) {
            const existingWallet = await client.query<StoredOpeningRow>(
              `SELECT o.id, ws.wallet_id, o.account_kind, o.provider, o.account, o.payer_user_id,
                      o.party_id, o.currency, o.minor_units::text, o.as_of_date::text, o.revision
               FROM company_opening_balance o
               JOIN wallet_source ws
                 ON ws.company_id = o.company_id
                AND ws.provider = o.provider
                AND ws.account_name = o.account
                AND ws.currency = o.currency
               WHERE o.company_id = $1
                 AND o.account_kind = 'wallet'
                 AND ws.wallet_id = $2
               FOR UPDATE OF o`,
              [companyId, walletId],
            );
            currentWallet = existingWallet.rows[0];
          }
          const replayedWallet = await resolveDurableOperationReceipt(
            walletFingerprint,
            currentWallet,
            walletId ?? undefined,
          );
          if (replayedWallet) {
            return mapRow(
              { ...replayedWallet.row, wallet_id: walletId },
              replayedWallet.snapshotVersion,
            );
          }
          if (currentWallet) {
            if (
              expectedId === null ||
              expectedRevision === null ||
              currentWallet.id !== expectedId ||
              currentWallet.revision !== expectedRevision
            ) {
              throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
            }
            assertDatesAfterLock(
              lockDate,
              [currentWallet.as_of_date, input.asOfDate],
              (message) => new OpeningBalanceError("conflict", message),
            );
            const updated = await client.query<StoredOpeningRow>(
              `UPDATE company_opening_balance
               SET minor_units = $3,
                   as_of_date = $4::date,
                   recorded_by = $5,
                   recorded_at = CURRENT_TIMESTAMP,
                   revision = revision + 1
               WHERE company_id = $1 AND id = $2 AND revision = $6
               RETURNING id, account_kind, provider, account, payer_user_id, party_id, currency,
                         minor_units::text, as_of_date::text, revision`,
              [
                companyId,
                currentWallet.id,
                parsed.minorUnits.toString(),
                input.asOfDate,
                userId,
                currentWallet.revision,
              ],
            );
            if (!updated.rows[0]) {
              throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
            }
            const nextVersion = await bumpSnapshotVersion();
            await recordDurableOperationReceipt(walletFingerprint, updated.rows[0], nextVersion);
            return mapRow({ ...updated.rows[0], wallet_id: walletId }, nextVersion);
          }
          if (expectedId !== null || expectedRevision !== null) {
            throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
          }
          assertDatesAfterLock(
            lockDate,
            input.asOfDate,
            (message) => new OpeningBalanceError("conflict", message),
          );
          const inserted = await client.query<StoredOpeningRow>(
            `INSERT INTO company_opening_balance
               (id, company_id, account_kind, provider, account, currency, minor_units, as_of_date, recorded_by)
             VALUES ($1,$2,'wallet',$3,$4,$5,$6,$7::date,$8)
             ON CONFLICT (company_id, provider, account, currency) WHERE account_kind = 'wallet'
             DO NOTHING
             RETURNING id, account_kind, provider, account, payer_user_id, party_id, currency,
                       minor_units::text, as_of_date::text, revision`,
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
          if (inserted.rows[0]) {
            const nextVersion = await bumpSnapshotVersion();
            await recordDurableOperationReceipt(walletFingerprint, inserted.rows[0], nextVersion);
            return mapRow({ ...inserted.rows[0], wallet_id: walletId }, nextVersion);
          }
          const raced = await client.query<StoredOpeningRow>(
            `SELECT id, account_kind, provider, account, payer_user_id, party_id, currency,
                    minor_units::text, as_of_date::text, revision
             FROM company_opening_balance
             WHERE company_id = $1 AND account_kind = 'wallet' AND provider = $2 AND account = $3 AND currency = $4`,
            [companyId, provider, account, input.currency],
          );
          const winner = raced.rows[0];
          const racedReplay = await resolveDurableOperationReceipt(
            walletFingerprint,
            winner,
            walletId ?? undefined,
          );
          if (racedReplay) {
            return mapRow({ ...racedReplay.row, wallet_id: walletId }, racedReplay.snapshotVersion);
          }
          throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
        }

        // Recognise an already-completed director-loan operation BEFORE requiring current
        // business-profile or active-party eligibility so retries survive counterparty archival,
        // while keeping explicit vs omitted partyId distinct so changed counterparties reject.
        const requestedPartyId =
          input.partyId === undefined
            ? null
            : typeof input.partyId === "string" && input.partyId.trim()
              ? input.partyId.trim()
              : (() => {
                  throw new OpeningBalanceError("validation", t("server.partyUnavailable"));
                })();
        const priorLoanOp = await client.query<{
          balance_id: string;
          resulting_revision: number;
          snapshot_version: number;
        }>(
          `SELECT balance_id, resulting_revision, snapshot_version
           FROM company_opening_balance_operation
           WHERE company_id = $1 AND recorded_by = $2 AND operation_id = $3`,
          [companyId, userId, operationId],
        );
        const existingLoanReceipt = priorLoanOp.rows[0];
        if (existingLoanReceipt) {
          const liveLoan = await client.query<StoredOpeningRow>(
            `SELECT id, account_kind, provider, account, payer_user_id, party_id, currency,
                    minor_units::text, as_of_date::text, revision
             FROM company_opening_balance
             WHERE company_id = $1 AND id = $2
             FOR SHARE`,
            [companyId, existingLoanReceipt.balance_id],
          );
          const row = liveLoan.rows[0];
          if (
            row &&
            row.account_kind === "director-loan" &&
            row.party_id &&
            row.revision === existingLoanReceipt.resulting_revision &&
            (requestedPartyId === null || requestedPartyId === row.party_id)
          ) {
            const replayFingerprint = JSON.stringify({
              accountKind: "director-loan",
              requestedPartyId,
              partyId: row.party_id,
              currency: input.currency,
              minorUnits: parsed.minorUnits.toString(),
              asOfDate: input.asOfDate,
              expectedId,
              expectedRevision,
            });
            const verified = await client.query<{ matches: boolean }>(
              `SELECT request_fingerprint = $4::jsonb AS matches
               FROM company_opening_balance_operation
               WHERE company_id = $1 AND recorded_by = $2 AND operation_id = $3`,
              [companyId, userId, operationId, replayFingerprint],
            );
            if (verified.rows[0]?.matches) {
              const partyMeta = await client.query<{ display_name: string }>(
                "SELECT display_name FROM company_party WHERE company_id = $1 AND id = $2",
                [companyId, row.party_id],
              );
              return mapRow(
                {
                  ...row,
                  party_name: partyMeta.rows[0]?.display_name ?? null,
                },
                existingLoanReceipt.snapshot_version,
              );
            }
          }
          throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
        }

        await requireUkLtd(client, companyId);
        const party = await resolveCompanyParty(client, companyId, userId, input.partyId);
        await lockLoanAccount(client, companyId, party.id, input.currency);
        const loanFingerprint = JSON.stringify({
          accountKind: "director-loan",
          requestedPartyId,
          partyId: party.id,
          currency: input.currency,
          minorUnits: parsed.minorUnits.toString(),
          asOfDate: input.asOfDate,
          expectedId,
          expectedRevision,
        });
        const existingLoan = await client.query<StoredOpeningRow>(
          `SELECT id, account_kind, provider, account, payer_user_id, party_id, currency,
                  minor_units::text, as_of_date::text, revision
           FROM company_opening_balance
           WHERE company_id = $1 AND account_kind = 'director-loan' AND party_id = $2 AND currency = $3
           FOR UPDATE`,
          [companyId, party.id, input.currency],
        );
        const currentLoan = existingLoan.rows[0];
        const replayedLoan = await resolveDurableOperationReceipt(loanFingerprint, currentLoan);
        if (replayedLoan) {
          return mapRow(
            { ...replayedLoan.row, party_name: party.displayName },
            replayedLoan.snapshotVersion,
          );
        }
        if (currentLoan) {
          if (
            expectedId === null ||
            expectedRevision === null ||
            currentLoan.id !== expectedId ||
            currentLoan.revision !== expectedRevision
          ) {
            throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
          }
          assertDatesAfterLock(
            lockDate,
            [currentLoan.as_of_date, input.asOfDate],
            (message) => new OpeningBalanceError("conflict", message),
          );
          const updated = await client.query<StoredOpeningRow>(
            `UPDATE company_opening_balance
             SET payer_user_id = $3,
                 minor_units = $4,
                 as_of_date = $5::date,
                 recorded_by = $6,
                 recorded_at = CURRENT_TIMESTAMP,
                 revision = revision + 1
             WHERE company_id = $1 AND id = $2 AND revision = $7
             RETURNING id, account_kind, provider, account, payer_user_id, party_id, currency,
                       minor_units::text, as_of_date::text, revision`,
            [
              companyId,
              currentLoan.id,
              party.linkedUserId,
              parsed.minorUnits.toString(),
              input.asOfDate,
              userId,
              currentLoan.revision,
            ],
          );
          if (!updated.rows[0]) {
            throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
          }
          await assertRepaymentsStayCovered(client, companyId, party.id, input.currency);
          const nextVersion = await bumpSnapshotVersion();
          await recordDurableOperationReceipt(loanFingerprint, updated.rows[0], nextVersion);
          return mapRow({ ...updated.rows[0], party_name: party.displayName }, nextVersion);
        }
        if (expectedId !== null || expectedRevision !== null) {
          throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
        }
        assertDatesAfterLock(
          lockDate,
          input.asOfDate,
          (message) => new OpeningBalanceError("conflict", message),
        );
        const insertedLoan = await client.query<StoredOpeningRow>(
          `INSERT INTO company_opening_balance
             (id, company_id, account_kind, payer_user_id, party_id, currency, minor_units, as_of_date, recorded_by)
           VALUES ($1,$2,'director-loan',$3,$4,$5,$6,$7::date,$8)
           ON CONFLICT (company_id, party_id, currency) WHERE account_kind = 'director-loan'
           DO NOTHING
           RETURNING id, account_kind, provider, account, payer_user_id, party_id, currency,
                     minor_units::text, as_of_date::text, revision`,
          [
            randomUUID(),
            companyId,
            party.linkedUserId,
            party.id,
            input.currency,
            parsed.minorUnits.toString(),
            input.asOfDate,
            userId,
          ],
        );
        if (insertedLoan.rows[0]) {
          await assertRepaymentsStayCovered(client, companyId, party.id, input.currency);
          const nextVersion = await bumpSnapshotVersion();
          await recordDurableOperationReceipt(loanFingerprint, insertedLoan.rows[0], nextVersion);
          return mapRow({ ...insertedLoan.rows[0], party_name: party.displayName }, nextVersion);
        }
        const racedLoan = await client.query<StoredOpeningRow>(
          `SELECT id, account_kind, provider, account, payer_user_id, party_id, currency,
                  minor_units::text, as_of_date::text, revision
           FROM company_opening_balance
           WHERE company_id = $1 AND account_kind = 'director-loan' AND party_id = $2 AND currency = $3`,
          [companyId, party.id, input.currency],
        );
        const loanWinner = racedLoan.rows[0];
        const racedLoanReplay = await resolveDurableOperationReceipt(loanFingerprint, loanWinner);
        if (racedLoanReplay) {
          return mapRow(
            { ...racedLoanReplay.row, party_name: party.displayName },
            racedLoanReplay.snapshotVersion,
          );
        }
        throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
      });
    },

    async deleteOpeningBalance(
      userId: string,
      companyId: string,
      id: string,
      expectedRevision: number,
    ): Promise<{ snapshotVersion: number }> {
      return write(userId, companyId, "settings.manage", async (client) => {
        if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
          throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
        }
        // Global lock hierarchy: company FOR UPDATE (Level 3) -> advisory("director-loan") -> child rows FOR UPDATE.
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const lockDate = await readCompanyLockDate(client, companyId);
        const peek = await client.query<{
          account_kind: "wallet" | "director-loan";
          party_id: string | null;
          currency: Currency;
        }>(
          "SELECT account_kind, party_id, currency FROM company_opening_balance WHERE company_id = $1 AND id = $2",
          [companyId, id],
        );
        const target = peek.rows[0];
        if (!target) {
          throw new OpeningBalanceError("not-found", t("server.openingNotFound"));
        }
        if (target.account_kind === "director-loan") {
          await requireUkLtd(client, companyId);
        }
        if (target.account_kind === "director-loan" && target.party_id) {
          await lockLoanAccount(client, companyId, target.party_id, target.currency);
        }
        const existing = await client.query<{
          account_kind: "wallet" | "director-loan";
          party_id: string | null;
          currency: Currency;
          as_of_date: string;
          revision: number;
        }>(
          "SELECT account_kind, party_id, currency, as_of_date::text, revision FROM company_opening_balance WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, id],
        );
        const row = existing.rows[0];
        if (!row) {
          throw new OpeningBalanceError("not-found", t("server.openingNotFound"));
        }
        if (row.revision !== expectedRevision) {
          throw new OpeningBalanceError("conflict", t("server.openingBalanceChanged"));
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
        if (row.account_kind === "director-loan" && row.party_id) {
          await assertRepaymentsStayCovered(client, companyId, row.party_id, row.currency);
        }
        const bumped = await client.query<{ opening_balance_version: number }>(
          `UPDATE company
           SET opening_balance_version = opening_balance_version + 1
           WHERE id = $1
           RETURNING opening_balance_version`,
          [companyId],
        );
        return { snapshotVersion: bumped.rows[0]?.opening_balance_version ?? 0 };
      });
    },
  };
}
