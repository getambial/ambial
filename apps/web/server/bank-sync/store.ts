import "server-only";

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { t } from "@/i18n/server";
import {
  type BankConnectionAccountView,
  type BankConnectionStatus,
  type BankConnectionView,
  type BankConnectorAuthKind,
  type BankConnectorId,
  type BankSyncResultView,
  type BankSyncRunStatus,
  type BankSyncRunView,
  type BankSyncTriggerKind,
  type ConnectTokenFeedInput,
  isBankConnectorId,
} from "../../lib/bank-sync";
import { type AppCurrency, isAppCurrency } from "../../lib/currencies";
import { companyReadOnly, companyTransaction } from "../company-transaction";
import { BankSyncCryptoError, decryptCredentials, encryptCredentials } from "./crypto";
import { ingestBankTransactions, ingestStripePayoutBatches } from "./ingest";
import { getBankConnector } from "./registry";
import {
  type AccountSyncTarget,
  type BankConnectorRegistryMap,
  BankSyncError,
  type DiscoveredAccount,
  type SyncDateWindow,
} from "./types";

const DEFAULT_INITIAL_SYNC_DAYS = 90;
const MAX_INITIAL_SYNC_DAYS = 365;
// 14-day overlap catches delayed card/hotel settlements safely because source_id dedup is idempotent.
const OVERLAP_DAYS = 14;
const MAX_CONSECUTIVE_FAILURES = 5;
const DEFAULT_SYNC_INTERVAL_MINUTES = 60;
const SCHEDULER_LEASE_MINUTES = 15;

type ConnectionRow = {
  id: string;
  company_id: string;
  connector_id: BankConnectorId;
  display_name: string;
  auth_kind: BankConnectorAuthKind;
  status: BankConnectionStatus;
  credentials_encrypted: string;
  credentials_iv: string;
  credentials_tag: string;
  consent_expires_at: Date | null;
  sync_interval_minutes: number;
  last_synced_at: Date | null;
  last_error: string | null;
  consecutive_failures: number;
  next_sync_at: Date | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
};

type AccountRow = {
  id: string;
  connection_id: string;
  external_account_id: string;
  external_sub_id: string | null;
  account_name: string;
  currency: AppCurrency;
  sync_enabled: boolean;
  cursor_date: string | null;
  latest_balance_minor_units: string | null;
  latest_balance_at: Date | null;
};

type RunRow = {
  id: string;
  connection_id: string;
  trigger_kind: BankSyncTriggerKind;
  status: BankSyncRunStatus;
  imported_count: number;
  duplicate_count: number;
  skipped_locked_count: number;
  error_message: string | null;
  started_at: Date;
  finished_at: Date;
};

function addDaysIso(isoDate: string, deltaDays: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

function computeWindow(
  cursorDate: string | null,
  initialDays: number,
  today: string,
): SyncDateWindow {
  const rawFrom = cursorDate
    ? addDaysIso(cursorDate, -OVERLAP_DAYS)
    : addDaysIso(today, -initialDays);
  const fromDate = rawFrom > today ? today : rawFrom;
  return { fromDate, toDate: today };
}

function sanitizeErrorMessage(error: unknown): string {
  if (error instanceof BankSyncError || error instanceof BankSyncCryptoError) {
    return error.message.slice(0, 500);
  }
  console.error("[bank-sync] Unexpected sync error:", error);
  return "Bank sync failed unexpectedly.";
}

function backoffMinutes(failures: number): number {
  return Math.min(15 * 2 ** Math.max(0, failures - 1), 720);
}

function toAccountView(row: AccountRow): BankConnectionAccountView {
  return {
    id: row.id,
    externalAccountId: row.external_account_id,
    accountName: row.account_name,
    currency: row.currency,
    syncEnabled: row.sync_enabled,
    cursorDate: row.cursor_date,
    latestBalance:
      row.latest_balance_minor_units !== null
        ? { currency: row.currency, minorUnits: row.latest_balance_minor_units }
        : null,
    latestBalanceAt: row.latest_balance_at ? row.latest_balance_at.toISOString() : null,
  };
}

function toRunView(row: RunRow): BankSyncRunView {
  return {
    id: row.id,
    triggerKind: row.trigger_kind,
    status: row.status,
    importedCount: row.imported_count,
    duplicateCount: row.duplicate_count,
    skippedLockedCount: row.skipped_locked_count,
    errorMessage: row.error_message,
    startedAt: row.started_at.toISOString(),
    finishedAt: row.finished_at.toISOString(),
  };
}

async function queryConnectionViews(
  client: PoolClient,
  companyId: string,
  connectionId?: string,
): Promise<BankConnectionView[]> {
  const connRes = await client.query<ConnectionRow>(
    `SELECT id, company_id, connector_id, display_name, auth_kind, status,
            credentials_encrypted, credentials_iv, credentials_tag,
            consent_expires_at, sync_interval_minutes, last_synced_at, last_error,
            consecutive_failures, next_sync_at, created_by, created_at, updated_at
     FROM bank_connection
     WHERE company_id = $1 ${connectionId ? "AND id = $2" : ""}
     ORDER BY created_at DESC, id`,
    connectionId ? [companyId, connectionId] : [companyId],
  );
  if (!connRes.rows.length) return [];

  const ids = connRes.rows.map((r) => r.id);
  const [accRes, runRes] = await Promise.all([
    client.query<AccountRow>(
      `SELECT id, connection_id, external_account_id, external_sub_id, account_name, currency,
              sync_enabled, cursor_date::text, latest_balance_minor_units::text, latest_balance_at
       FROM bank_connection_account
       WHERE company_id = $1 AND connection_id = ANY($2::text[])
       ORDER BY account_name, currency, id`,
      [companyId, ids],
    ),
    client.query<RunRow>(
      `SELECT id, connection_id, trigger_kind, status, imported_count, duplicate_count,
              skipped_locked_count, error_message, started_at, finished_at
       FROM (
         SELECT *, row_number() OVER (PARTITION BY connection_id ORDER BY started_at DESC, id DESC) AS rn
         FROM bank_sync_run
         WHERE company_id = $1 AND connection_id = ANY($2::text[])
       ) ranked
       WHERE rn <= 5
       ORDER BY started_at DESC, id DESC`,
      [companyId, ids],
    ),
  ]);

  const accountsByConn = new Map<string, BankConnectionAccountView[]>();
  for (const row of accRes.rows) {
    const list = accountsByConn.get(row.connection_id) ?? [];
    list.push(toAccountView(row));
    accountsByConn.set(row.connection_id, list);
  }
  const runsByConn = new Map<string, BankSyncRunView[]>();
  for (const row of runRes.rows) {
    const list = runsByConn.get(row.connection_id) ?? [];
    list.push(toRunView(row));
    runsByConn.set(row.connection_id, list);
  }

  return connRes.rows.map((row) => ({
    id: row.id,
    connectorId: row.connector_id,
    displayName: row.display_name,
    authKind: row.auth_kind,
    status: row.status,
    consentExpiresAt: row.consent_expires_at ? row.consent_expires_at.toISOString() : null,
    syncIntervalMinutes: row.sync_interval_minutes,
    lastSyncedAt: row.last_synced_at ? row.last_synced_at.toISOString() : null,
    lastError: row.last_error,
    consecutiveFailures: row.consecutive_failures,
    nextSyncAt: row.next_sync_at ? row.next_sync_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    accounts: accountsByConn.get(row.id) ?? [],
    recentRuns: runsByConn.get(row.id) ?? [],
  }));
}

async function upsertDiscoveredAccounts(
  client: PoolClient,
  companyId: string,
  connectionId: string,
  accounts: readonly DiscoveredAccount[],
  observedAtIso: string,
) {
  for (const acc of accounts) {
    const hasBalance =
      acc.latestBalanceMinorUnits !== undefined && acc.latestBalanceMinorUnits !== null;
    const balanceAt = hasBalance ? (acc.latestBalanceAt ?? observedAtIso) : null;
    await client.query(
      `INSERT INTO bank_connection_account (
         id, connection_id, company_id, external_account_id, external_sub_id,
         account_name, currency, latest_balance_minor_units, latest_balance_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (connection_id, external_account_id) DO UPDATE
         SET external_sub_id = EXCLUDED.external_sub_id,
             latest_balance_minor_units = CASE
               WHEN EXCLUDED.latest_balance_minor_units IS NOT NULL
                 AND (bank_connection_account.latest_balance_at IS NULL
                   OR EXCLUDED.latest_balance_at >= bank_connection_account.latest_balance_at)
               THEN EXCLUDED.latest_balance_minor_units
               ELSE bank_connection_account.latest_balance_minor_units
             END,
             latest_balance_at = CASE
               WHEN EXCLUDED.latest_balance_at IS NOT NULL
                 AND (bank_connection_account.latest_balance_at IS NULL
                   OR EXCLUDED.latest_balance_at >= bank_connection_account.latest_balance_at)
               THEN EXCLUDED.latest_balance_at
               ELSE bank_connection_account.latest_balance_at
             END`,
      [
        randomUUID(),
        connectionId,
        companyId,
        acc.externalAccountId,
        acc.externalSubId ?? null,
        acc.accountName.slice(0, 120),
        acc.currency,
        hasBalance ? acc.latestBalanceMinorUnits?.toString() : null,
        balanceAt,
      ],
    );
  }
}

export type BankSyncStoreOptions = {
  registry?: BankConnectorRegistryMap;
  fetcher?: typeof fetch;
  encryptionSecret?: string;
  now?: () => Date;
};

export function bankSyncStore(database: Pool, options: BankSyncStoreOptions = {}) {
  const scoped = companyTransaction(
    database,
    () => new BankSyncError("not-found", t("server.companyUnavailable")),
  );
  const readOnly = companyReadOnly(
    database,
    () => new BankSyncError("not-found", t("server.companyUnavailable")),
  );
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? (() => new Date());

  async function runSyncInternal(
    actorUserId: string,
    companyId: string,
    connectionId: string,
    triggerKind: BankSyncTriggerKind,
    initialDays: number,
  ): Promise<BankSyncResultView> {
    // 1) Read connection, company reporting currency and accounts inside a short membership-checked transaction.
    const loaded = await readOnly(actorUserId, companyId, async (client) => {
      const companyRes = await client.query<{ reporting_currency: string }>(
        "SELECT reporting_currency FROM company WHERE id = $1",
        [companyId],
      );
      const rawCurrency = companyRes.rows[0]?.reporting_currency;
      const reportingCurrency: AppCurrency = isAppCurrency(rawCurrency) ? rawCurrency : "GBP";

      const connRes = await client.query<ConnectionRow>(
        `SELECT id, company_id, connector_id, display_name, auth_kind, status,
                credentials_encrypted, credentials_iv, credentials_tag,
                consent_expires_at, sync_interval_minutes, last_synced_at, last_error,
                consecutive_failures, next_sync_at, created_by, created_at, updated_at
         FROM bank_connection
         WHERE company_id = $1 AND id = $2`,
        [companyId, connectionId],
      );
      const connection = connRes.rows[0];
      if (!connection) {
        throw new BankSyncError("not-found", "Connected bank feed not found.");
      }
      const accRes = await client.query<AccountRow>(
        `SELECT id, connection_id, external_account_id, external_sub_id, account_name, currency,
                sync_enabled, cursor_date::text, latest_balance_minor_units::text, latest_balance_at
         FROM bank_connection_account
         WHERE company_id = $1 AND connection_id = $2
         ORDER BY account_name, currency, id`,
        [companyId, connectionId],
      );
      return { connection, accounts: accRes.rows, reportingCurrency };
    });

    const { connection, accounts, reportingCurrency } = loaded;
    const connector = getBankConnector(connection.connector_id, options.registry);
    const runId = randomUUID();
    const startedAt = now();
    const today = startedAt.toISOString().slice(0, 10);
    const syncBatchKey = `sync:${connection.id}:${runId}`;

    // 2) Execute all outbound network I/O outside any PostgreSQL transaction.
    try {
      const credentials = decryptCredentials<{ token?: string } & Record<string, unknown>>(
        {
          ciphertext: connection.credentials_encrypted,
          iv: connection.credentials_iv,
          tag: connection.credentials_tag,
        },
        companyId,
        connection.connector_id,
        connection.id,
        options.encryptionSecret,
      );

      if (connector.dataKind === "bank-transactions") {
        const enabledAccounts = accounts.filter((a) => a.sync_enabled);
        const syncedPerAccount: {
          account: AccountRow;
          transactions: Awaited<ReturnType<typeof connector.syncAccount>>["transactions"];
          latestBalanceMinorUnits: bigint | null;
          latestBalanceAt: string | null;
        }[] = [];

        for (const account of enabledAccounts) {
          const target: AccountSyncTarget = {
            externalAccountId: account.external_account_id,
            externalSubId: account.external_sub_id,
            accountName: account.account_name,
            currency: account.currency,
          };
          const window = computeWindow(account.cursor_date, initialDays, today);
          const result =
            connector.authKind === "token"
              ? await connector.syncAccount(
                  { token: String(credentials.token ?? "") },
                  target,
                  window,
                  fetcher,
                )
              : await connector.syncAccount(credentials, target, window, fetcher);
          syncedPerAccount.push({
            account,
            transactions: result.transactions,
            latestBalanceMinorUnits: result.latestBalanceMinorUnits ?? null,
            latestBalanceAt: result.latestBalanceAt ?? null,
          });
        }

        // 3) Commit ingested rows, monotonic cursors and audit run under company FOR UPDATE.
        return await scoped(actorUserId, companyId, async (client) => {
          await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
          const connCheck = await client.query<{
            id: string;
            status: BankConnectionStatus;
            updated_at: Date;
          }>(
            "SELECT id, status, updated_at FROM bank_connection WHERE company_id = $1 AND id = $2 FOR UPDATE",
            [companyId, connectionId],
          );
          const liveConn = connCheck.rows[0];
          if (!liveConn) {
            throw new BankSyncError("not-found", "Connected bank feed not found.");
          }

          // Re-read sync_enabled inside the commit transaction so mid-sync account pauses are respected.
          const liveAccounts = await client.query<{ id: string; sync_enabled: boolean }>(
            "SELECT id, sync_enabled FROM bank_connection_account WHERE company_id = $1 AND connection_id = $2 FOR UPDATE",
            [companyId, connectionId],
          );
          const enabledNow = new Set(
            liveAccounts.rows.filter((row) => row.sync_enabled).map((row) => row.id),
          );

          let importedCount = 0;
          let duplicateCount = 0;
          let skippedLockedCount = 0;

          const finishedAt = now();
          for (const item of syncedPerAccount) {
            if (!enabledNow.has(item.account.id)) continue;
            const counts = await ingestBankTransactions(client, {
              companyId,
              actorUserId,
              provider: connector.statementProvider,
              accountName: item.account.account_name,
              currency: item.account.currency,
              syncBatchKey,
              transactions: item.transactions,
            });
            importedCount += counts.importedCount;
            duplicateCount += counts.duplicateCount;
            skippedLockedCount += counts.skippedLockedCount;

            const balanceAt =
              item.latestBalanceMinorUnits !== null
                ? (item.latestBalanceAt ?? finishedAt.toISOString())
                : null;
            await client.query(
              `UPDATE bank_connection_account
               SET cursor_date = CASE
                     WHEN $3::date IS NOT NULL
                     THEN greatest(coalesce(cursor_date, $3::date), $3::date)
                     ELSE cursor_date
                   END,
                   latest_balance_minor_units = CASE
                     WHEN $4::bigint IS NOT NULL
                       AND (latest_balance_at IS NULL OR $5::timestamptz >= latest_balance_at)
                     THEN $4::bigint
                     ELSE latest_balance_minor_units
                   END,
                   latest_balance_at = CASE
                     WHEN $5::timestamptz IS NOT NULL
                       AND (latest_balance_at IS NULL OR $5::timestamptz >= latest_balance_at)
                     THEN $5::timestamptz
                     ELSE latest_balance_at
                   END
               WHERE company_id = $1 AND id = $2`,
              [
                companyId,
                item.account.id,
                counts.maxProcessedDate,
                item.latestBalanceMinorUnits !== null
                  ? item.latestBalanceMinorUnits.toString()
                  : null,
                balanceAt,
              ],
            );
          }

          const nextSyncAt = new Date(
            finishedAt.getTime() + connection.sync_interval_minutes * 60_000,
          );
          const status: BankSyncRunStatus = skippedLockedCount > 0 ? "partial" : "succeeded";
          const errorMessage =
            skippedLockedCount > 0
              ? `${skippedLockedCount} historical transaction${skippedLockedCount === 1 ? "" : "s"} on or before your lock date ${skippedLockedCount === 1 ? "was" : "were"} skipped.`
              : null;

          // Never clobber a newer `needs-reauth` transition written by a competing sync while we were in flight.
          const clobberedByReauth =
            liveConn.status === "needs-reauth" && liveConn.updated_at > startedAt;
          if (!clobberedByReauth) {
            await client.query(
              `UPDATE bank_connection
               SET status = 'active',
                   last_synced_at = greatest(coalesce(last_synced_at, $3), $3),
                   next_sync_at = $4,
                   consecutive_failures = 0,
                   last_error = $5,
                   updated_at = $3
               WHERE company_id = $1 AND id = $2`,
              [companyId, connectionId, finishedAt, nextSyncAt, errorMessage],
            );
          }
          await client.query(
            `INSERT INTO bank_sync_run (
               id, connection_id, company_id, trigger_kind, triggered_by, status,
               imported_count, duplicate_count, skipped_locked_count, error_message, started_at, finished_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
              runId,
              connectionId,
              companyId,
              triggerKind,
              triggerKind === "scheduled" ? null : actorUserId,
              status,
              importedCount,
              duplicateCount,
              skippedLockedCount,
              errorMessage,
              startedAt,
              finishedAt,
            ],
          );
          return {
            runId,
            status,
            importedCount,
            duplicateCount,
            skippedLockedCount,
            errorMessage,
          };
        });
      }

      // Payout-batch connector (Stripe)
      const enabledAccounts = accounts.filter((a) => a.sync_enabled);
      const earliestCursor =
        enabledAccounts
          .map((a) => a.cursor_date)
          .filter((d): d is string => Boolean(d))
          .sort()[0] ?? null;
      const window = computeWindow(earliestCursor, initialDays, today);
      const result = enabledAccounts.length
        ? await connector.syncPayoutBatches(
            { token: String(credentials.token ?? "") },
            window,
            fetcher,
            reportingCurrency,
          )
        : { batches: [], accounts: undefined, skippedWarnings: undefined };

      return await scoped(actorUserId, companyId, async (client) => {
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const connCheck = await client.query<{
          id: string;
          status: BankConnectionStatus;
          updated_at: Date;
        }>(
          "SELECT id, status, updated_at FROM bank_connection WHERE company_id = $1 AND id = $2 FOR UPDATE",
          [companyId, connectionId],
        );
        const liveConn = connCheck.rows[0];
        if (!liveConn) {
          throw new BankSyncError("not-found", "Connected bank feed not found.");
        }

        const liveAccounts = await client.query<{
          id: string;
          currency: AppCurrency;
          sync_enabled: boolean;
        }>(
          "SELECT id, currency, sync_enabled FROM bank_connection_account WHERE company_id = $1 AND connection_id = $2 FOR UPDATE",
          [companyId, connectionId],
        );
        const enabledCurrencies = new Set(
          liveAccounts.rows.filter((row) => row.sync_enabled).map((row) => row.currency),
        );
        const filteredBatches = result.batches.filter((batch) =>
          enabledCurrencies.has(batch.currency as AppCurrency),
        );

        const counts = await ingestStripePayoutBatches(client, {
          companyId,
          actorUserId,
          syncBatchKey,
          batches: filteredBatches,
        });
        const finishedAt = now();
        if (result.accounts?.length) {
          await upsertDiscoveredAccounts(
            client,
            companyId,
            connectionId,
            result.accounts,
            finishedAt.toISOString(),
          );
        }

        for (const acc of liveAccounts.rows) {
          if (!acc.sync_enabled) continue;
          const currencyMax = counts.maxDateByCurrency.get(acc.currency);
          if (!currencyMax) continue;
          await client.query(
            `UPDATE bank_connection_account
             SET cursor_date = greatest(coalesce(cursor_date, $3::date), $3::date)
             WHERE company_id = $1 AND id = $2`,
            [companyId, acc.id, currencyMax],
          );
        }

        const nextSyncAt = new Date(
          finishedAt.getTime() + connection.sync_interval_minutes * 60_000,
        );
        const warnings = result.skippedWarnings ?? [];
        const status: BankSyncRunStatus = warnings.length > 0 ? "partial" : "succeeded";
        const errorMessage = warnings.length > 0 ? warnings.join(" ").slice(0, 500) : null;

        const clobberedByReauth =
          liveConn.status === "needs-reauth" && liveConn.updated_at > startedAt;
        if (!clobberedByReauth) {
          await client.query(
            `UPDATE bank_connection
             SET status = 'active',
                 last_synced_at = greatest(coalesce(last_synced_at, $3), $3),
                 next_sync_at = $4,
                 consecutive_failures = 0,
                 last_error = $5,
                 updated_at = $3
             WHERE company_id = $1 AND id = $2`,
            [companyId, connectionId, finishedAt, nextSyncAt, errorMessage],
          );
        }
        await client.query(
          `INSERT INTO bank_sync_run (
             id, connection_id, company_id, trigger_kind, triggered_by, status,
             imported_count, duplicate_count, skipped_locked_count, error_message, started_at, finished_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$10,$11)`,
          [
            runId,
            connectionId,
            companyId,
            triggerKind,
            triggerKind === "scheduled" ? null : actorUserId,
            status,
            counts.importedCount,
            counts.duplicateCount,
            errorMessage,
            startedAt,
            finishedAt,
          ],
        );
        return {
          runId,
          status,
          importedCount: counts.importedCount,
          duplicateCount: counts.duplicateCount,
          skippedLockedCount: 0,
          errorMessage,
        };
      });
    } catch (error) {
      // Rethrow membership/connection not-found on scheduled runs so syncDueConnections can mark needs-reauth.
      if (
        triggerKind === "scheduled" &&
        error instanceof BankSyncError &&
        error.code === "not-found"
      ) {
        throw error;
      }

      const errorMessage = sanitizeErrorMessage(error);
      const isAuthFailure =
        (error instanceof BankSyncError && error.code === "auth") ||
        error instanceof BankSyncCryptoError;
      const finishedAt = now();

      try {
        await scoped(actorUserId, companyId, async (client) => {
          await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
          const check = await client.query<{
            consecutive_failures: number;
            last_synced_at: Date | null;
          }>(
            "SELECT consecutive_failures, last_synced_at FROM bank_connection WHERE company_id = $1 AND id = $2 FOR UPDATE",
            [companyId, connectionId],
          );
          const row = check.rows[0];
          if (!row) return;

          // If a newer sync already succeeded after we started, record this failed run without clobbering status.
          const supersededBySuccess = row.last_synced_at && row.last_synced_at > startedAt;
          if (!supersededBySuccess || isAuthFailure) {
            const nextFailures = row.consecutive_failures + 1;
            const nextStatus: BankConnectionStatus = isAuthFailure
              ? "needs-reauth"
              : nextFailures >= MAX_CONSECUTIVE_FAILURES
                ? "error"
                : "active";
            const nextSyncAt =
              nextStatus === "active"
                ? new Date(finishedAt.getTime() + backoffMinutes(nextFailures) * 60_000)
                : null;

            await client.query(
              `UPDATE bank_connection
               SET status = $3,
                   consecutive_failures = $4,
                   last_error = $5,
                   next_sync_at = $6,
                   updated_at = $7
               WHERE company_id = $1 AND id = $2`,
              [
                companyId,
                connectionId,
                nextStatus,
                nextFailures,
                errorMessage,
                nextSyncAt,
                finishedAt,
              ],
            );
          }
          await client.query(
            `INSERT INTO bank_sync_run (
               id, connection_id, company_id, trigger_kind, triggered_by, status,
               imported_count, duplicate_count, skipped_locked_count, error_message, started_at, finished_at
             ) VALUES ($1,$2,$3,$4,$5,'failed',0,0,0,$6,$7,$8)`,
            [
              runId,
              connectionId,
              companyId,
              triggerKind,
              triggerKind === "scheduled" ? null : actorUserId,
              errorMessage,
              startedAt,
              finishedAt,
            ],
          );
        });
      } catch {
        // Best-effort audit record.
      }

      return {
        runId,
        status: "failed",
        importedCount: 0,
        duplicateCount: 0,
        skippedLockedCount: 0,
        errorMessage,
      };
    }
  }

  return {
    async listConnections(userId: string, companyId: string): Promise<BankConnectionView[]> {
      return readOnly(userId, companyId, (client) => queryConnectionViews(client, companyId));
    },

    async connectTokenFeed(
      userId: string,
      companyId: string,
      input: ConnectTokenFeedInput,
    ): Promise<{ connection: BankConnectionView; initialSync: BankSyncResultView }> {
      if (!input || !isBankConnectorId(input.connectorId)) {
        throw new BankSyncError("validation", "Choose a supported bank or payment connector.");
      }
      const token = typeof input.token === "string" ? input.token.trim() : "";
      if (!token || token.length > 4096) {
        throw new BankSyncError("validation", "Enter a valid API access token.");
      }
      if (
        input.initialSyncDays !== undefined &&
        (typeof input.initialSyncDays !== "number" || !Number.isFinite(input.initialSyncDays))
      ) {
        throw new BankSyncError(
          "validation",
          "Initial history window must be a valid number of days.",
        );
      }
      const initialSyncDays =
        input.initialSyncDays !== undefined
          ? Math.max(1, Math.min(MAX_INITIAL_SYNC_DAYS, Math.trunc(input.initialSyncDays)))
          : DEFAULT_INITIAL_SYNC_DAYS;
      const requestedLabel = typeof input.displayName === "string" ? input.displayName.trim() : "";

      // Verify membership and read company reporting currency BEFORE making any outbound HTTP call.
      const reportingCurrency = await readOnly(userId, companyId, async (client) => {
        const res = await client.query<{ reporting_currency: string }>(
          "SELECT reporting_currency FROM company WHERE id = $1",
          [companyId],
        );
        const raw = res.rows[0]?.reporting_currency;
        return isAppCurrency(raw) ? raw : ("GBP" as AppCurrency);
      });

      const connector = getBankConnector(input.connectorId, options.registry);
      if (connector.authKind !== "token") {
        throw new BankSyncError(
          "validation",
          `${connector.descriptor.name} uses OAuth rather than an API token.`,
        );
      }

      const discovered = await connector.validateAndDiscover({ token }, fetcher, reportingCurrency);
      const displayName = (requestedLabel || discovered.displayName).slice(0, 120);
      const connectionId = randomUUID();
      const encrypted = encryptCredentials(
        { token },
        companyId,
        input.connectorId,
        connectionId,
        options.encryptionSecret,
      );

      const createdAt = now();
      const nextSyncAt = new Date(createdAt.getTime() + DEFAULT_SYNC_INTERVAL_MINUTES * 60_000);

      await scoped(userId, companyId, async (client) => {
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        await client.query(
          `INSERT INTO bank_connection (
             id, company_id, connector_id, display_name, auth_kind, status,
             credentials_encrypted, credentials_iv, credentials_tag, credentials_key_version,
             metadata, sync_interval_minutes, next_sync_at, created_by, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,'token','active',$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$13)`,
          [
            connectionId,
            companyId,
            input.connectorId,
            displayName,
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.tag,
            encrypted.keyVersion,
            JSON.stringify(discovered.metadata ?? {}),
            DEFAULT_SYNC_INTERVAL_MINUTES,
            nextSyncAt,
            userId,
            createdAt,
          ],
        );
        await upsertDiscoveredAccounts(
          client,
          companyId,
          connectionId,
          discovered.accounts,
          createdAt.toISOString(),
        );
      });

      const initialSync = await runSyncInternal(
        userId,
        companyId,
        connectionId,
        "initial",
        initialSyncDays,
      );
      const views = await readOnly(userId, companyId, (client) =>
        queryConnectionViews(client, companyId, connectionId),
      );
      const connection = views[0];
      if (!connection) {
        throw new BankSyncError("not-found", "Connected bank feed could not be loaded.");
      }
      return { connection, initialSync };
    },

    /** Rotates/updates credentials on an existing token connection without losing accounts, cursors or history. */
    async reconnectTokenFeed(
      userId: string,
      companyId: string,
      connectionId: string,
      rawToken: string,
    ): Promise<{ connection: BankConnectionView; sync: BankSyncResultView }> {
      const token = typeof rawToken === "string" ? rawToken.trim() : "";
      if (!token || token.length > 4096) {
        throw new BankSyncError("validation", "Enter a valid API access token.");
      }

      const existing = await readOnly(userId, companyId, async (client) => {
        const companyRes = await client.query<{ reporting_currency: string }>(
          "SELECT reporting_currency FROM company WHERE id = $1",
          [companyId],
        );
        const rawCur = companyRes.rows[0]?.reporting_currency;
        const reportingCurrency: AppCurrency = isAppCurrency(rawCur) ? rawCur : "GBP";

        const connRes = await client.query<{
          id: string;
          connector_id: BankConnectorId;
          auth_kind: BankConnectorAuthKind;
          sync_interval_minutes: number;
        }>(
          "SELECT id, connector_id, auth_kind, sync_interval_minutes FROM bank_connection WHERE company_id = $1 AND id = $2",
          [companyId, connectionId],
        );
        const conn = connRes.rows[0];
        if (!conn) throw new BankSyncError("not-found", "Connected bank feed not found.");
        return { conn, reportingCurrency };
      });

      const connector = getBankConnector(existing.conn.connector_id, options.registry);
      if (connector.authKind !== "token") {
        throw new BankSyncError(
          "validation",
          `${connector.descriptor.name} uses OAuth rather than an API token.`,
        );
      }

      const discovered = await connector.validateAndDiscover(
        { token },
        fetcher,
        existing.reportingCurrency,
      );
      const encrypted = encryptCredentials(
        { token },
        companyId,
        existing.conn.connector_id,
        connectionId,
        options.encryptionSecret,
      );
      const updatedAt = now();
      const nextSyncAt = new Date(
        updatedAt.getTime() + existing.conn.sync_interval_minutes * 60_000,
      );

      await scoped(userId, companyId, async (client) => {
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const updated = await client.query(
          `UPDATE bank_connection
           SET credentials_encrypted = $3,
               credentials_iv = $4,
               credentials_tag = $5,
               credentials_key_version = $6,
               status = 'active',
               consecutive_failures = 0,
               last_error = NULL,
               next_sync_at = $7,
               created_by = $8,
               updated_at = $9
           WHERE company_id = $1 AND id = $2`,
          [
            companyId,
            connectionId,
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.tag,
            encrypted.keyVersion,
            nextSyncAt,
            userId,
            updatedAt,
          ],
        );
        if (!updated.rowCount) {
          throw new BankSyncError("not-found", "Connected bank feed not found.");
        }
        await upsertDiscoveredAccounts(
          client,
          companyId,
          connectionId,
          discovered.accounts,
          updatedAt.toISOString(),
        );
      });

      const sync = await runSyncInternal(
        userId,
        companyId,
        connectionId,
        "manual",
        DEFAULT_INITIAL_SYNC_DAYS,
      );
      const views = await readOnly(userId, companyId, (client) =>
        queryConnectionViews(client, companyId, connectionId),
      );
      const connection = views[0];
      if (!connection) {
        throw new BankSyncError("not-found", "Connected bank feed could not be loaded.");
      }
      return { connection, sync };
    },

    async syncConnection(
      userId: string,
      companyId: string,
      connectionId: string,
    ): Promise<BankSyncResultView> {
      return runSyncInternal(userId, companyId, connectionId, "manual", DEFAULT_INITIAL_SYNC_DAYS);
    },

    async toggleAccountSync(
      userId: string,
      companyId: string,
      connectionId: string,
      accountId: string,
      enabled: boolean,
    ): Promise<void> {
      return scoped(userId, companyId, async (client) => {
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const res = await client.query(
          `UPDATE bank_connection_account
           SET sync_enabled = $4
           WHERE company_id = $1 AND connection_id = $2 AND id = $3`,
          [companyId, connectionId, accountId, Boolean(enabled)],
        );
        if (!res.rowCount) {
          throw new BankSyncError("not-found", "Connected account not found.");
        }
      });
    },

    async disconnectConnection(
      userId: string,
      companyId: string,
      connectionId: string,
    ): Promise<void> {
      return scoped(userId, companyId, async (client) => {
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const res = await client.query(
          "DELETE FROM bank_connection WHERE company_id = $1 AND id = $2",
          [companyId, connectionId],
        );
        if (!res.rowCount) {
          throw new BankSyncError("not-found", "Connected bank feed not found.");
        }
      });
    },

    /**
     * Claims due active connections using `FOR UPDATE SKIP LOCKED` with a short lease,
     * releases the DB connection immediately, then syncs each claimed feed without pinning pool clients.
     */
    async syncDueConnections(limit = 20): Promise<{ processed: number; failed: number }> {
      const claimTime = now();
      const leaseUntil = new Date(claimTime.getTime() + SCHEDULER_LEASE_MINUTES * 60_000);
      const client = await database.connect();
      let claimed: { id: string; company_id: string; created_by: string }[] = [];
      try {
        await client.query("BEGIN");
        const res = await client.query<{
          id: string;
          company_id: string;
          created_by: string;
        }>(
          `WITH due AS (
             SELECT id
             FROM bank_connection
             WHERE status = 'active'
               AND (next_sync_at IS NULL OR next_sync_at <= $1)
             ORDER BY next_sync_at NULLS FIRST, id
             LIMIT $2
             FOR UPDATE SKIP LOCKED
           )
           UPDATE bank_connection bc
           SET next_sync_at = $3
           FROM due
           WHERE bc.id = due.id
           RETURNING bc.id, bc.company_id, bc.created_by`,
          [claimTime, Math.max(1, Math.min(100, limit)), leaseUntil],
        );
        await client.query("COMMIT");
        claimed = res.rows;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      let processed = 0;
      let failed = 0;
      for (const row of claimed) {
        try {
          const result = await runSyncInternal(
            row.created_by,
            row.company_id,
            row.id,
            "scheduled",
            DEFAULT_INITIAL_SYNC_DAYS,
          );
          processed++;
          if (result.status === "failed") failed++;
        } catch (error) {
          failed++;
          // If the original creator is no longer a company member, pause auto-sync cleanly.
          if (error instanceof BankSyncError && error.code === "not-found") {
            await database.query(
              `UPDATE bank_connection
               SET status = 'needs-reauth', next_sync_at = NULL,
                   last_error = 'Reconnect this feed under an active company member.',
                   updated_at = $2
               WHERE id = $1`,
              [row.id, now()],
            );
          }
        }
      }
      return { processed, failed };
    },
  };
}
