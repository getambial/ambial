import "server-only";

import { createHash, randomUUID } from "node:crypto";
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
import { DEMO_EMAIL } from "../demo/seed";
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
// 14-day overlap catches delayed settlement adjustments safely because source_id dedup is idempotent.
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
  credentials_encrypted: string | null;
  credentials_iv: string | null;
  credentials_tag: string | null;
  credentials_key_version: number;
  credentials_revision: number;
  sync_generation: number;
  provider_principal_id: string | null;
  initial_sync_days: number;
  metadata: Record<string, unknown> | null;
  consent_expires_at: Date | null;
  sync_interval_minutes: number;
  last_synced_at: Date | null;
  last_error: string | null;
  consecutive_failures: number;
  next_sync_at: Date | null;
  lease_token: string | null;
  lease_expires_at: Date | null;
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
  history_start_date: string | null;
  cursor_date: string | null;
  unresolved_from_date: string | null;
  latest_balance_minor_units: string | null;
  latest_balance_at: Date | null;
  removed_at: Date | null;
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

/** Exact inclusive N-day start date (e.g. 30 days ending 2026-04-30 starts 2026-04-01). */
function computeHistoryStartDate(today: string, initialDays: number): string {
  const clamped = Math.max(1, Math.min(MAX_INITIAL_SYNC_DAYS, Math.trunc(initialDays)));
  return addDaysIso(today, -(clamped - 1));
}

function minIsoDate(...dates: (string | null | undefined)[]): string | null {
  let earliest: string | null = null;
  for (const d of dates) {
    if (!d) continue;
    if (!earliest || d < earliest) earliest = d;
  }
  return earliest;
}

function computeAccountWindow(
  account: Pick<AccountRow, "cursor_date" | "history_start_date" | "unresolved_from_date">,
  initialDays: number,
  today: string,
): SyncDateWindow {
  let baseFrom: string;
  if (account.cursor_date) {
    const overlapFrom = addDaysIso(account.cursor_date, -OVERLAP_DAYS);
    // Clamp incremental overlap so it never expands earlier than the user's selected initial history boundary.
    baseFrom =
      account.history_start_date && overlapFrom < account.history_start_date
        ? account.history_start_date
        : overlapFrom;
  } else {
    baseFrom = account.history_start_date ?? computeHistoryStartDate(today, initialDays);
  }
  const rawFrom = minIsoDate(baseFrom, account.unresolved_from_date) ?? baseFrom;
  const fromDate = rawFrom > today ? today : rawFrom;
  return { fromDate, toDate: today };
}

function sanitizeErrorMessage(error: unknown): string {
  if (error instanceof BankSyncError || error instanceof BankSyncCryptoError) {
    return error.message.slice(0, 500);
  }
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error("[bank-sync] Unexpected sync error:", errorName);
  return "Bank sync failed unexpectedly.";
}

function backoffMinutes(failures: number): number {
  return Math.min(15 * 2 ** Math.max(0, failures - 1), 720);
}

function shortAccountTag(externalAccountId: string): string {
  return createHash("sha256").update(externalAccountId).digest("hex").slice(0, 6);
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

async function isCompanySharedDemo(client: PoolClient, companyId: string): Promise<boolean> {
  const res = await client.query(
    `SELECT 1
     FROM company_member m
     JOIN "user" u ON u.id = m.user_id
     WHERE m.company_id = $1 AND lower(u.email) = lower($2)
     LIMIT 1`,
    [companyId, DEMO_EMAIL],
  );
  return res.rows.length > 0;
}

async function assertNotSharedDemo(client: PoolClient, companyId: string): Promise<void> {
  if (await isCompanySharedDemo(client, companyId)) {
    throw new BankSyncError(
      "validation",
      "Live bank feeds cannot be connected to the shared public demo workspace.",
    );
  }
}

async function recordBalanceObservation(
  client: PoolClient,
  params: {
    companyId: string;
    accountId: string;
    provider: BankConnectorId;
    accountName: string;
    currency: AppCurrency;
    balanceMinorUnits: bigint;
    observedAtIso: string;
  },
): Promise<void> {
  const observedDate = params.observedAtIso.slice(0, 10);
  await client.query(
    `INSERT INTO bank_account_balance_observation (
       id, company_id, account_id, provider, account_name, currency,
       balance_minor_units, observed_date, observed_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9::timestamptz)`,
    [
      randomUUID(),
      params.companyId,
      params.accountId,
      params.provider,
      params.accountName,
      params.currency,
      params.balanceMinorUnits.toString(),
      observedDate,
      params.observedAtIso,
    ],
  );
}

async function queryConnectionViews(
  client: PoolClient,
  companyId: string,
  connectionId?: string,
): Promise<BankConnectionView[]> {
  const connRes = await client.query<ConnectionRow>(
    `SELECT id, company_id, connector_id, display_name, auth_kind, status,
            credentials_encrypted, credentials_iv, credentials_tag, credentials_key_version,
            credentials_revision, provider_principal_id, initial_sync_days, metadata,
            consent_expires_at, sync_interval_minutes, last_synced_at, last_error,
            consecutive_failures, next_sync_at, lease_token, lease_expires_at,
            created_by, created_at, updated_at
     FROM bank_connection
     WHERE company_id = $1
       AND status <> 'disconnected'
       ${connectionId ? "AND id = $2" : ""}
     ORDER BY created_at DESC, id`,
    connectionId ? [companyId, connectionId] : [companyId],
  );
  if (!connRes.rows.length) return [];

  const ids = connRes.rows.map((r) => r.id);
  const [accRes, runRes] = await Promise.all([
    client.query<AccountRow>(
      `SELECT id, connection_id, external_account_id, external_sub_id, account_name, currency,
              sync_enabled, history_start_date::text, cursor_date::text, unresolved_from_date::text,
              latest_balance_minor_units::text, latest_balance_at, removed_at
       FROM bank_connection_account
       WHERE company_id = $1 AND connection_id = ANY($2::text[]) AND removed_at IS NULL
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

/**
 * Upserts discovered accounts while enforcing a stable, collision-free wallet identity across
 * ALL connections (active and disconnected) of the same `(companyId, connectorId)`:
 * - Reconnecting the same `external_account_id` reuses its canonical `account_name` (even if renamed at the bank).
 * - Two different `external_account_id`s sharing the same display name and currency get distinct canonical names.
 * - Non-null balances append an immutable observation row in `bank_account_balance_observation`.
 */
async function upsertDiscoveredAccounts(
  client: PoolClient,
  companyId: string,
  connectionId: string,
  connectorId: BankConnectorId,
  accounts: readonly DiscoveredAccount[],
  observedAtIso: string,
  historyStartDate: string,
): Promise<void> {
  if (!accounts.length) return;

  // Load existing accounts across ALL connections (including disconnected) for this company and connector.
  const existingAccRes = await client.query<{
    connection_id: string;
    external_account_id: string;
    account_name: string;
    currency: AppCurrency;
  }>(
    `SELECT a.connection_id, a.external_account_id, a.account_name, a.currency
     FROM bank_connection_account a
     JOIN bank_connection c ON c.company_id = a.company_id AND c.id = a.connection_id
     WHERE a.company_id = $1 AND c.connector_id = $2
     ORDER BY a.created_at ASC, a.id ASC`,
    [companyId, connectorId],
  );

  // Map (external_account_id, currency) -> canonical wallet name, track claimed (name, currency),
  // and guard against unexpected currency mutation on an existing (connection_id, external_account_id).
  const canonicalByExternal = new Map<string, string>();
  const claimedNames = new Map<string, string>(); // (name, currency) -> external_account_id
  const existingCurrencyOnConnection = new Map<string, AppCurrency>();
  for (const row of existingAccRes.rows) {
    if (row.connection_id === connectionId) {
      existingCurrencyOnConnection.set(row.external_account_id, row.currency);
    }
    const extKey = `${row.external_account_id}\0${row.currency}`;
    if (!canonicalByExternal.has(extKey)) {
      canonicalByExternal.set(extKey, row.account_name);
    }
    const nameKey = `${row.account_name}\0${row.currency}`;
    if (!claimedNames.has(nameKey)) {
      claimedNames.set(nameKey, row.external_account_id);
    }
  }

  const seenInBatch = new Map<string, AppCurrency>();
  for (const acc of accounts) {
    const batchCurrency = seenInBatch.get(acc.externalAccountId);
    if (batchCurrency && batchCurrency !== acc.currency) {
      throw new BankSyncError(
        "conflict",
        `Provider returned conflicting currencies (${batchCurrency} and ${acc.currency}) for account ${acc.externalAccountId}.`,
      );
    }
    seenInBatch.set(acc.externalAccountId, acc.currency);
    const previousCurrency = existingCurrencyOnConnection.get(acc.externalAccountId);
    if (previousCurrency && previousCurrency !== acc.currency) {
      throw new BankSyncError(
        "conflict",
        `Connected account ${acc.externalAccountId} changed currency from ${previousCurrency} to ${acc.currency} unexpectedly.`,
      );
    }
    const extKey = `${acc.externalAccountId}\0${acc.currency}`;
    let canonicalName = canonicalByExternal.get(extKey);
    if (!canonicalName) {
      const baseName = acc.accountName.trim().slice(0, 120) || `${connectorId} ${acc.currency}`;
      const baseKey = `${baseName}\0${acc.currency}`;
      const existingOwner = claimedNames.get(baseKey);
      if (!existingOwner || existingOwner === acc.externalAccountId) {
        canonicalName = baseName;
      } else {
        const tag = shortAccountTag(acc.externalAccountId);
        let candidate = `${baseName.slice(0, 120 - tag.length - 3)} (${tag})`;
        let n = 2;
        while (claimedNames.has(`${candidate}\0${acc.currency}`)) {
          const extra = ` (${tag}-${n})`;
          candidate = `${baseName.slice(0, 120 - extra.length)}${extra}`;
          n++;
        }
        canonicalName = candidate;
      }
      canonicalByExternal.set(extKey, canonicalName);
      claimedNames.set(`${canonicalName}\0${acc.currency}`, acc.externalAccountId);
    }

    const hasBalance =
      acc.latestBalanceMinorUnits !== undefined && acc.latestBalanceMinorUnits !== null;
    const balanceAt = hasBalance ? (acc.latestBalanceAt ?? observedAtIso) : null;
    const inserted = await client.query<{ id: string; account_name: string }>(
      `INSERT INTO bank_connection_account (
         id, connection_id, company_id, external_account_id, external_sub_id,
         account_name, currency, history_start_date,
         latest_balance_minor_units, latest_balance_at, removed_at, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,NULL,$11::timestamptz)
       ON CONFLICT (connection_id, external_account_id) DO UPDATE
         SET external_sub_id = EXCLUDED.external_sub_id,
             removed_at = NULL,
             history_start_date = coalesce(bank_connection_account.history_start_date, EXCLUDED.history_start_date),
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
             END
       RETURNING id, account_name`,
      [
        randomUUID(),
        connectionId,
        companyId,
        acc.externalAccountId,
        acc.externalSubId ?? null,
        canonicalName,
        acc.currency,
        historyStartDate,
        hasBalance ? acc.latestBalanceMinorUnits?.toString() : null,
        balanceAt,
        observedAtIso,
      ],
    );
    const saved = inserted.rows[0];
    if (
      saved &&
      hasBalance &&
      balanceAt &&
      acc.latestBalanceMinorUnits !== null &&
      acc.latestBalanceMinorUnits !== undefined
    ) {
      await recordBalanceObservation(client, {
        companyId,
        accountId: saved.id,
        provider: connectorId,
        accountName: saved.account_name,
        currency: acc.currency,
        balanceMinorUnits: acc.latestBalanceMinorUnits,
        observedAtIso: balanceAt,
      });
    }
  }
}

export type BankSyncStoreOptions = {
  registry?: BankConnectorRegistryMap;
  fetcher?: typeof fetch;
  encryptionSecret?: string;
  keyRing?: Record<number, string>;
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
    overrideInitialDays?: number,
    leaseToken?: string,
  ): Promise<BankSyncResultView> {
    // 1) Read connection, company reporting currency and accounts inside a short membership-checked transaction.
    const loaded = await readOnly(actorUserId, companyId, async (client) => {
      await assertNotSharedDemo(client, companyId);
      const companyRes = await client.query<{ reporting_currency: string }>(
        "SELECT reporting_currency FROM company WHERE id = $1",
        [companyId],
      );
      const rawCurrency = companyRes.rows[0]?.reporting_currency;
      const reportingCurrency: AppCurrency = isAppCurrency(rawCurrency) ? rawCurrency : "GBP";

      const connRes = await client.query<ConnectionRow>(
        `SELECT id, company_id, connector_id, display_name, auth_kind, status,
                credentials_encrypted, credentials_iv, credentials_tag, credentials_key_version,
                credentials_revision, sync_generation, provider_principal_id, initial_sync_days, metadata,
                consent_expires_at, sync_interval_minutes, last_synced_at, last_error,
                consecutive_failures, next_sync_at, lease_token, lease_expires_at,
                created_by, created_at, updated_at
         FROM bank_connection
         WHERE company_id = $1 AND id = $2 AND status <> 'disconnected'`,
        [companyId, connectionId],
      );
      const connection = connRes.rows[0];
      if (!connection) {
        throw new BankSyncError("not-found", "Connected bank feed not found.");
      }
      const accRes = await client.query<AccountRow>(
        `SELECT id, connection_id, external_account_id, external_sub_id, account_name, currency,
                sync_enabled, history_start_date::text, cursor_date::text, unresolved_from_date::text,
                latest_balance_minor_units::text, latest_balance_at, removed_at
         FROM bank_connection_account
         WHERE company_id = $1 AND connection_id = $2 AND removed_at IS NULL
         ORDER BY account_name, currency, id`,
        [companyId, connectionId],
      );
      return { connection, accounts: accRes.rows, reportingCurrency };
    });

    const { connection, accounts, reportingCurrency } = loaded;
    const capturedRevision = connection.credentials_revision;
    const capturedSyncGeneration = connection.sync_generation;
    const effectiveInitialDays = overrideInitialDays ?? connection.initial_sync_days;
    const connector = getBankConnector(connection.connector_id, options.registry);
    const runId = randomUUID();
    const startedAt = now();
    const today = startedAt.toISOString().slice(0, 10);
    const syncBatchKey = `sync:${connection.id}:${runId}`;

    // 2) Execute all outbound network I/O outside any PostgreSQL transaction.
    try {
      if (
        !connection.credentials_encrypted ||
        !connection.credentials_iv ||
        !connection.credentials_tag
      ) {
        throw new BankSyncError("not-found", "Connected bank feed has been disconnected.");
      }
      const credentials = decryptCredentials<{ token?: string } & Record<string, unknown>>(
        {
          ciphertext: connection.credentials_encrypted,
          iv: connection.credentials_iv,
          tag: connection.credentials_tag,
          keyVersion: connection.credentials_key_version,
        },
        companyId,
        connection.connector_id,
        connection.id,
        options.encryptionSecret,
        options.keyRing ? { keyRing: options.keyRing } : undefined,
      );

      if (connector.dataKind === "bank-transactions") {
        const enabledAccounts = accounts.filter((a) => a.sync_enabled);
        const syncedPerAccount: {
          account: AccountRow;
          window: SyncDateWindow;
          transactions: Awaited<ReturnType<typeof connector.syncAccount>>["transactions"];
          latestBalanceMinorUnits: bigint | null;
          latestBalanceAt: string | null;
          warnings: string[];
          unresolvedFromDate: string | null;
        }[] = [];

        for (const account of enabledAccounts) {
          const target: AccountSyncTarget = {
            externalAccountId: account.external_account_id,
            externalSubId: account.external_sub_id,
            accountName: account.account_name,
            currency: account.currency,
          };
          const window = computeAccountWindow(account, effectiveInitialDays, today);
          const result =
            connector.authKind === "token"
              ? await connector.syncAccount(
                  { token: String(credentials.token ?? "") },
                  target,
                  window,
                  fetcher,
                  now,
                )
              : await connector.syncAccount(credentials, target, window, fetcher);
          syncedPerAccount.push({
            account,
            window,
            transactions: result.transactions,
            latestBalanceMinorUnits: result.latestBalanceMinorUnits ?? null,
            latestBalanceAt: result.latestBalanceAt ?? null,
            warnings: result.warnings ?? [],
            unresolvedFromDate: result.unresolvedFromDate ?? null,
          });
        }

        // 3) Commit ingested rows, monotonic cursors, unresolved boundaries and audit run under company FOR UPDATE.
        return await scoped(actorUserId, companyId, async (client) => {
          await assertNotSharedDemo(client, companyId);
          await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
          const connCheck = await client.query<{
            id: string;
            status: BankConnectionStatus;
            credentials_revision: number;
            sync_generation: number;
            lease_token: string | null;
            updated_at: Date;
          }>(
            `SELECT id, status, credentials_revision, sync_generation, lease_token, updated_at
             FROM bank_connection
             WHERE company_id = $1 AND id = $2 FOR UPDATE`,
            [companyId, connectionId],
          );
          const liveConn = connCheck.rows[0];
          if (!liveConn || liveConn.status === "disconnected") {
            throw new BankSyncError("not-found", "Connected bank feed not found.");
          }
          // Guard against stale commits after credential rotation, competing sync completion or lease reclamation.
          if (
            liveConn.credentials_revision !== capturedRevision ||
            liveConn.sync_generation !== capturedSyncGeneration ||
            (leaseToken && liveConn.lease_token !== leaseToken)
          ) {
            return {
              runId,
              status: "failed",
              importedCount: 0,
              duplicateCount: 0,
              skippedLockedCount: 0,
              errorMessage: "Sync was superseded by a newer credential update or sync worker.",
            };
          }

          // Re-read live accounts inside the commit transaction so mid-sync account pauses are respected.
          const liveAccounts = await client.query<{
            id: string;
            sync_enabled: boolean;
            removed_at: Date | null;
            unresolved_from_date: string | null;
          }>(
            `SELECT id, sync_enabled, removed_at, unresolved_from_date::text
             FROM bank_connection_account
             WHERE company_id = $1 AND connection_id = $2 FOR UPDATE`,
            [companyId, connectionId],
          );
          const liveById = new Map(liveAccounts.rows.map((row) => [row.id, row]));

          let importedCount = 0;
          let duplicateCount = 0;
          let skippedLockedCount = 0;
          const allWarnings: string[] = [];

          const finishedAt = now();
          for (const item of syncedPerAccount) {
            const liveAcc = liveById.get(item.account.id);
            if (!liveAcc?.sync_enabled || liveAcc.removed_at) continue;
            const counts = await ingestBankTransactions(client, {
              companyId,
              actorUserId,
              provider: connector.statementProvider,
              accountName: item.account.account_name,
              currency: item.account.currency,
              syncBatchKey,
              importedAt: startedAt,
              transactions: item.transactions,
            });
            importedCount += counts.importedCount;
            duplicateCount += counts.duplicateCount;
            skippedLockedCount += counts.skippedLockedCount;
            if (item.warnings.length) allWarnings.push(...item.warnings);

            const balanceAt =
              item.latestBalanceMinorUnits !== null
                ? (item.latestBalanceAt ?? finishedAt.toISOString())
                : null;

            const newUnresolved = minIsoDate(
              counts.earliestSkippedLockedDate,
              item.unresolvedFromDate,
            );
            // Keep any earlier unresolved boundary if this window did not cover it; clear only when covered cleanly.
            const nextUnresolved =
              newUnresolved ??
              (liveAcc.unresolved_from_date && item.window.fromDate > liveAcc.unresolved_from_date
                ? liveAcc.unresolved_from_date
                : null);

            await client.query(
              `UPDATE bank_connection_account
               SET cursor_date = CASE
                     WHEN $3::date IS NOT NULL
                     THEN greatest(coalesce(cursor_date, $3::date), $3::date)
                     ELSE cursor_date
                   END,
                   unresolved_from_date = $4::date,
                   latest_balance_minor_units = CASE
                     WHEN $5::bigint IS NOT NULL
                       AND (latest_balance_at IS NULL OR $6::timestamptz >= latest_balance_at)
                     THEN $5::bigint
                     ELSE latest_balance_minor_units
                   END,
                   latest_balance_at = CASE
                     WHEN $6::timestamptz IS NOT NULL
                       AND (latest_balance_at IS NULL OR $6::timestamptz >= latest_balance_at)
                     THEN $6::timestamptz
                     ELSE latest_balance_at
                   END
               WHERE company_id = $1 AND id = $2`,
              [
                companyId,
                item.account.id,
                counts.maxProcessedDate,
                nextUnresolved,
                item.latestBalanceMinorUnits !== null
                  ? item.latestBalanceMinorUnits.toString()
                  : null,
                balanceAt,
              ],
            );

            if (nextUnresolved === null) {
              // If a fresh connection cleanly covered an earlier disconnected/removed account's unresolved
              // boundary for the same canonical wallet, clear that historical boundary now that history recovered.
              await client.query(
                `UPDATE bank_connection_account a
                 SET unresolved_from_date = NULL
                 FROM bank_connection c
                 WHERE a.company_id = $1
                   AND c.company_id = a.company_id
                   AND c.id = a.connection_id
                   AND c.connector_id = $2
                   AND a.account_name = $3
                   AND a.currency = $4
                   AND a.id <> $5
                   AND a.unresolved_from_date IS NOT NULL
                   AND a.unresolved_from_date >= $6::date`,
                [
                  companyId,
                  connection.connector_id,
                  item.account.account_name,
                  item.account.currency,
                  item.account.id,
                  item.window.fromDate,
                ],
              );
            }

            if (item.latestBalanceMinorUnits !== null && balanceAt) {
              await recordBalanceObservation(client, {
                companyId,
                accountId: item.account.id,
                provider: connection.connector_id,
                accountName: item.account.account_name,
                currency: item.account.currency,
                balanceMinorUnits: item.latestBalanceMinorUnits,
                observedAtIso: balanceAt,
              });
            }
          }

          const nextSyncAt = new Date(
            finishedAt.getTime() + connection.sync_interval_minutes * 60_000,
          );
          const messageParts: string[] = [];
          if (skippedLockedCount > 0) {
            messageParts.push(
              `${skippedLockedCount} historical transaction${skippedLockedCount === 1 ? "" : "s"} on or before your lock date ${skippedLockedCount === 1 ? "was" : "were"} skipped.`,
            );
          }
          if (allWarnings.length > 0) {
            messageParts.push(...allWarnings);
          }
          const status: BankSyncRunStatus = messageParts.length > 0 ? "partial" : "succeeded";
          const errorMessage =
            messageParts.length > 0 ? messageParts.join(" ").slice(0, 500) : null;

          // Never clobber a newer `needs-reauth` transition written by a competing sync while we were in flight.
          const clobberedByReauth =
            liveConn.status === "needs-reauth" && liveConn.updated_at > startedAt;
          if (!clobberedByReauth) {
            await client.query(
              `UPDATE bank_connection
               SET status = 'active',
                   sync_generation = sync_generation + 1,
                   last_synced_at = greatest(coalesce(last_synced_at, $3), $3),
                   next_sync_at = $4,
                   consecutive_failures = 0,
                   last_error = $5,
                   lease_token = NULL,
                   lease_expires_at = NULL,
                   updated_at = $3
               WHERE company_id = $1 AND id = $2`,
              [companyId, connectionId, finishedAt, nextSyncAt, errorMessage],
            );
          } else {
            await client.query(
              `UPDATE bank_connection
               SET sync_generation = sync_generation + 1,
                   lease_token = CASE WHEN lease_token = $3 THEN NULL ELSE lease_token END,
                   lease_expires_at = CASE WHEN lease_token = $3 THEN NULL ELSE lease_expires_at END
               WHERE company_id = $1 AND id = $2`,
              [companyId, connectionId, leaseToken ?? null],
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
      const historyStartForNew = computeHistoryStartDate(today, effectiveInitialDays);
      // Include every enabled account (including accounts with null cursors!) so newly discovered currencies get full backfill.
      const windowStarts = enabledAccounts.map(
        (acc) => computeAccountWindow(acc, effectiveInitialDays, today).fromDate,
      );
      const earliestFrom = minIsoDate(...windowStarts, today) ?? today;
      const window: SyncDateWindow = {
        fromDate: earliestFrom,
        toDate: today,
      };

      // Only skip already-imported payouts when resuming from a prior budget-exhausted pass so
      // normal incremental syncs still hash-verify every payout in the overlap window while
      // multi-page backfills always make guaranteed forward progress even with dormant currencies.
      const resumingFromBudget = connection.metadata?.stripeBudgetResume === true;
      const skipExistingPayoutIds =
        enabledAccounts.length && resumingFromBudget
          ? await readOnly(actorUserId, companyId, async (client) => {
              const res = await client.query<{ payout_id: string }>(
                `SELECT payout_id
                 FROM stripe_payout_batch
                 WHERE company_id = $1 AND payout_date BETWEEN $2::date AND $3::date`,
                [companyId, window.fromDate, window.toDate],
              );
              return new Set(res.rows.map((r) => r.payout_id));
            })
          : undefined;

      const result = enabledAccounts.length
        ? await connector.syncPayoutBatches(
            { token: String(credentials.token ?? "") },
            window,
            fetcher,
            reportingCurrency,
            { ...(skipExistingPayoutIds ? { skipExistingPayoutIds } : {}), now },
          )
        : {
            batches: [],
            accounts: undefined,
            skippedWarnings: undefined,
            unresolvedFromDate: undefined,
            budgetExhausted: false,
          };

      return await scoped(actorUserId, companyId, async (client) => {
        await assertNotSharedDemo(client, companyId);
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const connCheck = await client.query<{
          id: string;
          status: BankConnectionStatus;
          credentials_revision: number;
          sync_generation: number;
          lease_token: string | null;
          updated_at: Date;
        }>(
          `SELECT id, status, credentials_revision, sync_generation, lease_token, updated_at
           FROM bank_connection
           WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [companyId, connectionId],
        );
        const liveConn = connCheck.rows[0];
        if (!liveConn || liveConn.status === "disconnected") {
          throw new BankSyncError("not-found", "Connected bank feed not found.");
        }
        if (
          liveConn.credentials_revision !== capturedRevision ||
          liveConn.sync_generation !== capturedSyncGeneration ||
          (leaseToken && liveConn.lease_token !== leaseToken)
        ) {
          return {
            runId,
            status: "failed",
            importedCount: 0,
            duplicateCount: 0,
            skippedLockedCount: 0,
            errorMessage: "Sync was superseded by a newer credential update or sync worker.",
          };
        }

        const finishedAt = now();
        // Upsert newly discovered accounts BEFORE filtering batches so new currencies are enabled immediately.
        if (result.accounts?.length) {
          await upsertDiscoveredAccounts(
            client,
            companyId,
            connectionId,
            connection.connector_id,
            result.accounts,
            finishedAt.toISOString(),
            historyStartForNew,
          );
        }

        const liveAccounts = await client.query<{
          id: string;
          currency: AppCurrency;
          sync_enabled: boolean;
          removed_at: Date | null;
          cursor_date: string | null;
          history_start_date: string | null;
          unresolved_from_date: string | null;
        }>(
          `SELECT id, currency, sync_enabled, removed_at,
                  cursor_date::text, history_start_date::text, unresolved_from_date::text
           FROM bank_connection_account
           WHERE company_id = $1 AND connection_id = $2 FOR UPDATE`,
          [companyId, connectionId],
        );
        const enabledCurrencies = new Set(
          liveAccounts.rows
            .filter((row) => row.sync_enabled && !row.removed_at)
            .map((row) => row.currency),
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

        for (const acc of liveAccounts.rows) {
          if (!acc.sync_enabled || acc.removed_at) continue;
          const currencyMax = counts.maxDateByCurrency.get(acc.currency) ?? null;
          const currencyLocked = counts.earliestLockedByCurrency.get(acc.currency) ?? null;
          const requiredStart = computeAccountWindow(acc, effectiveInitialDays, today).fromDate;
          // If the fetch window started after this account's required coverage start, do NOT advance its cursor
          // past the uncovered gap and record unresolved_from_date so the next sync backfills completely.
          const uncoveredStart = window.fromDate > requiredStart ? requiredStart : null;
          const safeCursorMax = uncoveredStart ? null : currencyMax;
          const newUnresolved = minIsoDate(
            currencyLocked,
            result.unresolvedFromDate,
            uncoveredStart,
          );
          const nextUnresolved =
            newUnresolved ??
            (acc.unresolved_from_date && window.fromDate > acc.unresolved_from_date
              ? acc.unresolved_from_date
              : null);

          await client.query(
            `UPDATE bank_connection_account
             SET cursor_date = CASE
                   WHEN $3::date IS NOT NULL
                   THEN greatest(coalesce(cursor_date, $3::date), $3::date)
                   ELSE cursor_date
                 END,
                 unresolved_from_date = $4::date
             WHERE company_id = $1 AND id = $2`,
            [companyId, acc.id, safeCursorMax, nextUnresolved],
          );
        }

        const nextSyncAt = new Date(
          finishedAt.getTime() + connection.sync_interval_minutes * 60_000,
        );
        const messageParts: string[] = [];
        if (counts.skippedLockedCount > 0) {
          messageParts.push(
            `${counts.skippedLockedCount} historical payout${counts.skippedLockedCount === 1 ? "" : "s"} on or before your lock date ${counts.skippedLockedCount === 1 ? "was" : "were"} skipped.`,
          );
        }
        if (result.skippedWarnings?.length) {
          messageParts.push(...result.skippedWarnings);
        }
        const status: BankSyncRunStatus = messageParts.length > 0 ? "partial" : "succeeded";
        const errorMessage = messageParts.length > 0 ? messageParts.join(" ").slice(0, 500) : null;

        const nextMetadata: Record<string, unknown> = {
          ...(connection.metadata ?? {}),
          stripeBudgetResume: Boolean(result.budgetExhausted),
        };
        const clobberedByReauth =
          liveConn.status === "needs-reauth" && liveConn.updated_at > startedAt;
        if (!clobberedByReauth) {
          await client.query(
            `UPDATE bank_connection
             SET status = 'active',
                 sync_generation = sync_generation + 1,
                 metadata = $6::jsonb,
                 last_synced_at = greatest(coalesce(last_synced_at, $3), $3),
                 next_sync_at = $4,
                 consecutive_failures = 0,
                 last_error = $5,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 updated_at = $3
             WHERE company_id = $1 AND id = $2`,
            [
              companyId,
              connectionId,
              finishedAt,
              nextSyncAt,
              errorMessage,
              JSON.stringify(nextMetadata),
            ],
          );
        } else {
          await client.query(
            `UPDATE bank_connection
             SET sync_generation = sync_generation + 1,
                 metadata = $4::jsonb,
                 lease_token = CASE WHEN lease_token = $3 THEN NULL ELSE lease_token END,
                 lease_expires_at = CASE WHEN lease_token = $3 THEN NULL ELSE lease_expires_at END
             WHERE company_id = $1 AND id = $2`,
            [companyId, connectionId, leaseToken ?? null, JSON.stringify(nextMetadata)],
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
            counts.importedCount,
            counts.duplicateCount,
            counts.skippedLockedCount,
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
          skippedLockedCount: counts.skippedLockedCount,
          errorMessage,
        };
      });
    } catch (error) {
      // Rethrow membership/connection not-found on scheduled runs so syncDueConnections can mark needs-reauth safely.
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
            status: BankConnectionStatus;
            credentials_revision: number;
            lease_token: string | null;
            consecutive_failures: number;
            last_synced_at: Date | null;
          }>(
            `SELECT status, credentials_revision, lease_token, consecutive_failures, last_synced_at
             FROM bank_connection
             WHERE company_id = $1 AND id = $2 FOR UPDATE`,
            [companyId, connectionId],
          );
          const row = check.rows[0];
          if (!row || row.status === "disconnected") return;

          // Critical race guard: if credentials were rotated or lease was reclaimed while this sync was in flight,
          // record the audit run WITHOUT downgrading the recovered connection back to needs-reauth/error.
          const supersededByRevision = row.credentials_revision !== capturedRevision;
          const supersededByLease = Boolean(leaseToken && row.lease_token !== leaseToken);
          const supersededBySuccess = Boolean(row.last_synced_at && row.last_synced_at > startedAt);

          if (
            !supersededByRevision &&
            !supersededByLease &&
            (!supersededBySuccess || isAuthFailure)
          ) {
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
                   lease_token = NULL,
                   lease_expires_at = NULL,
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
          } else if (leaseToken && row.lease_token === leaseToken) {
            await client.query(
              `UPDATE bank_connection
               SET lease_token = NULL, lease_expires_at = NULL
               WHERE company_id = $1 AND id = $2 AND lease_token = $3`,
              [companyId, connectionId, leaseToken],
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

    async isSharedDemoWorkspace(userId: string, companyId: string): Promise<boolean> {
      return readOnly(userId, companyId, (client) => isCompanySharedDemo(client, companyId));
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

      // Verify membership, block shared public demo and read reporting currency BEFORE any outbound HTTP call.
      const reportingCurrency = await readOnly(userId, companyId, async (client) => {
        await assertNotSharedDemo(client, companyId);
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

      const discovered = await connector.validateAndDiscover(
        { token },
        fetcher,
        reportingCurrency,
        now,
      );
      const displayName = (requestedLabel || discovered.displayName).slice(0, 120);
      const connectionId = randomUUID();
      const encrypted = encryptCredentials(
        { token },
        companyId,
        input.connectorId,
        connectionId,
        options.encryptionSecret,
        options.keyRing ? { keyRing: options.keyRing } : undefined,
      );

      const createdAt = now();
      const historyStartDate = computeHistoryStartDate(
        createdAt.toISOString().slice(0, 10),
        initialSyncDays,
      );
      const nextSyncAt = new Date(createdAt.getTime() + DEFAULT_SYNC_INTERVAL_MINUTES * 60_000);

      await scoped(userId, companyId, async (client) => {
        await assertNotSharedDemo(client, companyId);
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        await client.query(
          `INSERT INTO bank_connection (
             id, company_id, connector_id, display_name, auth_kind, status,
             credentials_encrypted, credentials_iv, credentials_tag, credentials_key_version,
             credentials_revision, provider_principal_id, initial_sync_days,
             metadata, sync_interval_minutes, next_sync_at, created_by, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,'token','active',$5,$6,$7,$8,1,$9,$10,$11::jsonb,$12,$13,$14,$15,$15)`,
          [
            connectionId,
            companyId,
            input.connectorId,
            displayName,
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.tag,
            encrypted.keyVersion,
            discovered.principalId ?? null,
            initialSyncDays,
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
          input.connectorId,
          discovered.accounts,
          createdAt.toISOString(),
          historyStartDate,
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

    /**
     * Rotates/updates credentials on an existing token connection without losing accounts,
     * cursors or history. Verifies provider principal/account continuity so a replacement token
     * cannot silently switch the underlying bank customer or Stripe merchant.
     */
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
        await assertNotSharedDemo(client, companyId);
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
          credentials_revision: number;
          provider_principal_id: string | null;
          initial_sync_days: number;
          metadata: Record<string, unknown> | null;
          sync_interval_minutes: number;
        }>(
          `SELECT id, connector_id, auth_kind, credentials_revision, provider_principal_id,
                  initial_sync_days, metadata, sync_interval_minutes
           FROM bank_connection
           WHERE company_id = $1 AND id = $2 AND status <> 'disconnected'`,
          [companyId, connectionId],
        );
        const conn = connRes.rows[0];
        if (!conn) throw new BankSyncError("not-found", "Connected bank feed not found.");

        const accRes = await client.query<{ external_account_id: string }>(
          `SELECT external_account_id
           FROM bank_connection_account
           WHERE company_id = $1 AND connection_id = $2 AND removed_at IS NULL`,
          [companyId, connectionId],
        );
        return {
          conn,
          existingAccountIds: new Set(accRes.rows.map((r) => r.external_account_id)),
          reportingCurrency,
        };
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
        now,
      );

      // Guard 1: Verify Stripe live/test mode continuity.
      const prevMode = existing.conn.metadata?.stripeMode;
      const nextMode = discovered.metadata?.stripeMode;
      if (prevMode && nextMode && prevMode !== nextMode) {
        throw new BankSyncError(
          "conflict",
          "The replacement key uses a different Stripe environment (live vs test). Connect it as a new feed instead.",
        );
      }

      // Guard 2: Verify stable provider principal identity.
      // For payout connectors without real per-account external IDs (e.g. Stripe), verified principal continuity
      // is mandatory so another merchant's key can never inherit existing currency cursors and history.
      if (connector.dataKind === "payout-batches") {
        if (
          !existing.conn.provider_principal_id ||
          !discovered.principalId ||
          discovered.principalId !== existing.conn.provider_principal_id
        ) {
          throw new BankSyncError(
            "conflict",
            "Cannot verify that the replacement key belongs to the same Stripe account. Grant Account read permission or disconnect and connect the new key as a fresh feed.",
          );
        }
      } else if (existing.conn.provider_principal_id) {
        if (
          !discovered.principalId ||
          discovered.principalId !== existing.conn.provider_principal_id
        ) {
          throw new BankSyncError(
            "conflict",
            "This replacement token belongs to a different account or cannot verify account identity. Connect it as a new feed instead.",
          );
        }
      }

      // Guard 3: For bank-transaction feeds (e.g. Starling), verify at least one existing external account overlaps.
      if (connector.dataKind === "bank-transactions" && existing.existingAccountIds.size > 0) {
        const hasOverlap = discovered.accounts.some((acc) =>
          existing.existingAccountIds.has(acc.externalAccountId),
        );
        if (!hasOverlap) {
          throw new BankSyncError(
            "conflict",
            "This replacement token does not have access to any of the accounts on this feed. Connect it as a new feed instead.",
          );
        }
      }

      const encrypted = encryptCredentials(
        { token },
        companyId,
        existing.conn.connector_id,
        connectionId,
        options.encryptionSecret,
        options.keyRing ? { keyRing: options.keyRing } : undefined,
      );
      const updatedAt = now();
      const historyStartDate = computeHistoryStartDate(
        updatedAt.toISOString().slice(0, 10),
        existing.conn.initial_sync_days,
      );
      const nextSyncAt = new Date(
        updatedAt.getTime() + existing.conn.sync_interval_minutes * 60_000,
      );

      const capturedRevision = existing.conn.credentials_revision;

      await scoped(userId, companyId, async (client) => {
        await assertNotSharedDemo(client, companyId);
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const live = await client.query<{ id: string; credentials_revision: number }>(
          `SELECT id, credentials_revision
           FROM bank_connection
           WHERE company_id = $1 AND id = $2 AND status <> 'disconnected' FOR UPDATE`,
          [companyId, connectionId],
        );
        const liveConn = live.rows[0];
        if (!liveConn) {
          throw new BankSyncError("not-found", "Connected bank feed not found.");
        }
        if (liveConn.credentials_revision !== capturedRevision) {
          throw new BankSyncError(
            "conflict",
            "Another credential update completed while this token was being validated. Refresh and try again.",
          );
        }
        await client.query(
          `UPDATE bank_connection
           SET credentials_encrypted = $3,
               credentials_iv = $4,
               credentials_tag = $5,
               credentials_key_version = $6,
               credentials_revision = credentials_revision + 1,
               provider_principal_id = coalesce(provider_principal_id, $7),
               status = 'active',
               consecutive_failures = 0,
               last_error = NULL,
               next_sync_at = $8,
               lease_token = NULL,
               lease_expires_at = NULL,
               created_by = $9,
               updated_at = $10
           WHERE company_id = $1 AND id = $2 AND status <> 'disconnected' AND credentials_revision = $11`,
          [
            companyId,
            connectionId,
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.tag,
            encrypted.keyVersion,
            discovered.principalId ?? null,
            nextSyncAt,
            userId,
            updatedAt,
            capturedRevision,
          ],
        );
        await upsertDiscoveredAccounts(
          client,
          companyId,
          connectionId,
          existing.conn.connector_id,
          discovered.accounts,
          updatedAt.toISOString(),
          historyStartDate,
        );
        // Mark bank accounts no longer returned by the replacement token as removed so they stop failing future syncs.
        if (connector.dataKind === "bank-transactions") {
          const activeExtIds = discovered.accounts.map((a) => a.externalAccountId);
          await client.query(
            `UPDATE bank_connection_account
             SET removed_at = $3, sync_enabled = false
             WHERE company_id = $1 AND connection_id = $2
               AND removed_at IS NULL
               AND NOT (external_account_id = ANY($4::text[]))`,
            [companyId, connectionId, updatedAt, activeExtIds],
          );
        }
      });

      const sync = await runSyncInternal(userId, companyId, connectionId, "manual");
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
      return runSyncInternal(userId, companyId, connectionId, "manual");
    },

    async toggleAccountSync(
      userId: string,
      companyId: string,
      connectionId: string,
      accountId: string,
      enabled: boolean,
    ): Promise<void> {
      return scoped(userId, companyId, async (client) => {
        await assertNotSharedDemo(client, companyId);
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const res = await client.query(
          `UPDATE bank_connection_account a
           SET sync_enabled = $4
           FROM bank_connection c
           WHERE a.company_id = $1 AND a.connection_id = $2 AND a.id = $3
             AND a.removed_at IS NULL
             AND c.company_id = a.company_id AND c.id = a.connection_id AND c.status <> 'disconnected'`,
          [companyId, connectionId, accountId, Boolean(enabled)],
        );
        if (!res.rowCount) {
          throw new BankSyncError("not-found", "Connected account not found.");
        }
        // Invalidate any in-flight sync so re-enabling a paused account cannot advance its cursor over uncovered history.
        await client.query(
          `UPDATE bank_connection
           SET sync_generation = sync_generation + 1, updated_at = $3
           WHERE company_id = $1 AND id = $2 AND status <> 'disconnected'`,
          [companyId, connectionId, now()],
        );
      });
    },

    /**
     * Tombstones the connection and destroys encrypted credentials immediately while retaining
     * immutable `bank_sync_run` audit history and `bank_account_balance_observation` snapshots.
     */
    async disconnectConnection(
      userId: string,
      companyId: string,
      connectionId: string,
    ): Promise<void> {
      return scoped(userId, companyId, async (client) => {
        await assertNotSharedDemo(client, companyId);
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const disconnectedAt = now();
        const res = await client.query(
          `UPDATE bank_connection
           SET status = 'disconnected',
               credentials_encrypted = NULL,
               credentials_iv = NULL,
               credentials_tag = NULL,
               credentials_revision = credentials_revision + 1,
               next_sync_at = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               disconnected_at = $3,
               updated_at = $3
           WHERE company_id = $1 AND id = $2 AND status <> 'disconnected'`,
          [companyId, connectionId, disconnectedAt],
        );
        if (!res.rowCount) {
          throw new BankSyncError("not-found", "Connected bank feed not found.");
        }
      });
    },

    /**
     * Claims due active connections one at a time right before executing each sync, attaching a
     * per-claim `lease_token` and releasing the DB connection before outbound HTTP so leases
     * cannot expire while queued behind earlier feeds and stale workers cannot clobber state.
     */
    async syncDueConnections(limit = 20): Promise<{ processed: number; failed: number }> {
      const maxConnections = Math.max(1, Math.min(100, limit));
      let processed = 0;
      let failed = 0;
      const attemptedIds = new Set<string>();

      for (let i = 0; i < maxConnections; i++) {
        const claimTime = now();
        const leaseUntil = new Date(claimTime.getTime() + SCHEDULER_LEASE_MINUTES * 60_000);
        const leaseToken = randomUUID();

        const client = await database.connect();
        let claimed: {
          id: string;
          company_id: string;
          created_by: string;
          credentials_revision: number;
        } | null = null;
        try {
          await client.query("BEGIN");
          const res = await client.query<{
            id: string;
            company_id: string;
            created_by: string;
            credentials_revision: number;
          }>(
            `WITH due AS (
               SELECT bc.id
               FROM bank_connection bc
               WHERE bc.status = 'active'
                 AND (bc.next_sync_at IS NULL OR bc.next_sync_at <= $1)
                 AND (bc.lease_expires_at IS NULL OR bc.lease_expires_at <= $1)
                 AND NOT (bc.id = ANY($4::text[]))
                 AND NOT EXISTS (
                   SELECT 1
                   FROM company_member m
                   JOIN "user" u ON u.id = m.user_id
                   WHERE m.company_id = bc.company_id AND lower(u.email) = lower($5)
                 )
               ORDER BY bc.next_sync_at NULLS FIRST, bc.id
               LIMIT 1
               FOR UPDATE SKIP LOCKED
             )
             UPDATE bank_connection bc
             SET lease_token = $2,
                 lease_expires_at = $3
             FROM due
             WHERE bc.id = due.id
             RETURNING bc.id, bc.company_id, bc.created_by, bc.credentials_revision`,
            [claimTime, leaseToken, leaseUntil, [...attemptedIds], DEMO_EMAIL],
          );
          await client.query("COMMIT");
          claimed = res.rows[0] ?? null;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }

        if (!claimed) break;
        attemptedIds.add(claimed.id);

        try {
          const result = await runSyncInternal(
            claimed.created_by,
            claimed.company_id,
            claimed.id,
            "scheduled",
            undefined,
            leaseToken,
          );
          processed++;
          if (result.status === "failed") failed++;
        } catch (error) {
          failed++;
          // If the original creator is no longer a company member, pause auto-sync ONLY if
          // neither the credentials revision nor lease token changed while we were running.
          if (error instanceof BankSyncError && error.code === "not-found") {
            await database.query(
              `UPDATE bank_connection
               SET status = 'needs-reauth',
                   next_sync_at = NULL,
                   lease_token = NULL,
                   lease_expires_at = NULL,
                   last_error = 'Reconnect this feed under an active company member.',
                   updated_at = $5
               WHERE id = $1
                 AND credentials_revision = $2
                 AND lease_token = $3
                 AND created_by = $4
                 AND status <> 'disconnected'`,
              [claimed.id, claimed.credentials_revision, leaseToken, claimed.created_by, now()],
            );
          }
        }
      }
      return { processed, failed };
    },
  };
}
