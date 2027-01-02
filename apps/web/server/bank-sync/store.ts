import "server-only";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type Currency, isCurrency } from "@ambial/core/money";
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
  isOAuthCountryCode,
  isOAuthPsuType,
  isValidConnectorSlug,
  type OAuthInstitutionView,
  type OAuthPsuType,
  type StartOAuthFeedInput,
} from "../../lib/bank-sync";
import { hasCompanyPermission, parsePersistedCompanyRole } from "../../lib/company-capabilities";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { ensureWalletSource } from "../wallets/store";
import { BankSyncCryptoError, decryptCredentials, encryptCredentials } from "./crypto";
import { ingestBankTransactions, ingestStripePayoutBatches } from "./ingest";
import { getBankConnector, syncedBankProvidersFromRegistry } from "./registry";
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
// PSD2 / UK Open Banking banks typically limit unattended background calls to 4 per day (every 6 hours).
const DEFAULT_OAUTH_SYNC_INTERVAL_MINUTES = 360;
const RATE_LIMIT_COOLDOWN_MINUTES = 360;
const SCHEDULER_LEASE_MINUTES = 15;
const OAUTH_STATE_TTL_MINUTES = 15;

function hashOAuthState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

function resolveOAuthCallbackUrl(connectorId: BankConnectorId, overrideBaseUrl?: string): string {
  const raw = (overrideBaseUrl ?? process.env.AMBIAL_URL)?.trim();
  if (!raw) {
    throw new BankSyncError(
      "validation",
      "AMBIAL_URL must be configured to use Open Banking OAuth connections.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new BankSyncError("validation", "AMBIAL_URL is not a valid URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new BankSyncError("validation", "AMBIAL_URL must use HTTP or HTTPS.");
  }
  if (process.env.NODE_ENV === "production" && parsed.protocol !== "https:") {
    throw new BankSyncError("validation", "AMBIAL_URL must use HTTPS in production.");
  }
  const base = parsed.toString().replace(/\/+$/, "");
  return `${base}/app/api/bank-sync/callback/${encodeURIComponent(connectorId)}`;
}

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
  currency: Currency;
  sync_enabled: boolean;
  history_start_date: string | null;
  cursor_date: string | null;
  unresolved_from_date: string | null;
  backfill_resume_date?: string | null;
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
  account: Pick<
    AccountRow,
    "cursor_date" | "history_start_date" | "unresolved_from_date" | "backfill_resume_date"
  >,
  initialDays: number,
  today: string,
): SyncDateWindow {
  // When resuming a budget-capped paginated backfill, advance strictly from the persisted
  // resume date so retries make guaranteed forward progress without re-pulling the 14-day overlap.
  if (account.backfill_resume_date) {
    const resumeFrom = account.backfill_resume_date > today ? today : account.backfill_resume_date;
    return { fromDate: resumeFrom, toDate: today, resumingBackfill: true };
  }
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

async function recordBalanceObservation(
  client: PoolClient,
  params: {
    companyId: string;
    accountId: string;
    provider: BankConnectorId;
    accountName: string;
    currency: Currency;
    balanceMinorUnits: bigint;
    observedDate?: string | null;
    observedAtIso: string;
  },
): Promise<void> {
  const observedDate = params.observedDate ?? params.observedAtIso.slice(0, 10);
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
  isBankTransactionConnector: boolean,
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
    currency: Currency;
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
  const existingCurrencyOnConnection = new Map<string, Currency>();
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

  const seenInBatch = new Map<string, Currency>();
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
         account_name, currency, history_start_date, unresolved_from_date,
         latest_balance_minor_units, latest_balance_at, removed_at, created_at, last_discovered_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$8::date,$9,$10,NULL,$11::timestamptz,$11::timestamptz)
       ON CONFLICT (connection_id, external_account_id) DO UPDATE
         SET external_sub_id = EXCLUDED.external_sub_id,
             removed_at = NULL,
             last_discovered_at = EXCLUDED.last_discovered_at,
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
    if (saved) {
      if (isBankTransactionConnector) {
        await ensureWalletSource(client, companyId, {
          provider: connectorId,
          accountName: saved.account_name,
          currency: acc.currency,
        });
      }
      if (acc.balanceObservations?.length) {
        for (const obs of acc.balanceObservations) {
          await recordBalanceObservation(client, {
            companyId,
            accountId: saved.id,
            provider: connectorId,
            accountName: saved.account_name,
            currency: acc.currency,
            balanceMinorUnits: obs.minorUnits,
            observedDate: obs.effectiveDate,
            observedAtIso: obs.observedAtIso,
          });
        }
      } else if (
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
          observedDate: acc.latestBalanceDate ?? null,
          observedAtIso: balanceAt,
        });
      }
    }
  }
}

export type BankSyncStoreOptions = {
  registry?: BankConnectorRegistryMap;
  fetcher?: typeof fetch;
  encryptionSecret?: string;
  keyRing?: Record<number, string>;
  appBaseUrl?: string;
  now?: () => Date;
};

export function bankSyncStore(database: Pool, options: BankSyncStoreOptions = {}) {
  const unavailable = () => new BankSyncError("not-found", t("server.companyUnavailable"));
  const forbidden = (companyId?: string) =>
    new BankSyncError(
      "validation",
      t("server.insufficientPermission"),
      companyId,
      "insufficient_permission",
    );
  const write = companyWrite(database, unavailable, () => forbidden());
  const readOnly = companyReadOnly(database, unavailable);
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
    const loaded = await readOnly(actorUserId, companyId, async (client, role) => {
      if (!hasCompanyPermission(role, "bookkeeping.write")) {
        throw forbidden(companyId);
      }
      const companyRes = await client.query<{ reporting_currency: string }>(
        "SELECT reporting_currency FROM company WHERE id = $1",
        [companyId],
      );
      const rawCurrency = companyRes.rows[0]?.reporting_currency;
      const reportingCurrency: Currency = isCurrency(rawCurrency) ? rawCurrency : "GBP";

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
                backfill_resume_date::text, latest_balance_minor_units::text, latest_balance_at, removed_at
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
        connection.auth_kind === "oauth" &&
        connection.consent_expires_at &&
        connection.consent_expires_at <= startedAt
      ) {
        throw new BankSyncError(
          "auth",
          "Your Open Banking consent has expired. Renew access to continue syncing.",
        );
      }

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
          latestBalanceDate: string | null;
          latestBalanceAt: string | null;
          balanceObservations: NonNullable<
            Awaited<ReturnType<typeof connector.syncAccount>>["balanceObservations"]
          >;
          warnings: string[];
          unresolvedFromDate: string | null;
          nextResumeDate: string | null;
          coveredFromDate: string | null;
          coveredToDate: string | null;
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
              : await connector.syncAccount(credentials, target, window, fetcher, now);
          syncedPerAccount.push({
            account,
            window,
            transactions: result.transactions,
            latestBalanceMinorUnits: result.latestBalanceMinorUnits ?? null,
            latestBalanceDate: result.latestBalanceDate ?? null,
            latestBalanceAt: result.latestBalanceAt ?? null,
            balanceObservations: result.balanceObservations ?? [],
            warnings: result.warnings ?? [],
            unresolvedFromDate: result.unresolvedFromDate ?? null,
            nextResumeDate: result.nextResumeDate ?? null,
            coveredFromDate: result.coveredFromDate ?? null,
            coveredToDate: result.coveredToDate ?? null,
          });
        }

        // 3) Commit ingested rows, monotonic cursors, unresolved boundaries and audit run under company FOR UPDATE.
        return await write(actorUserId, companyId, "bookkeeping.write", async (client, role) => {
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
            // Reconcile replaced references across every calendar date completely fetched in this pass,
            // even if restricted history or a malformed row marked an unresolved boundary elsewhere.
            const reconcileCoverageWindow =
              connector.reconcilesReplacedReferences &&
              item.coveredFromDate &&
              item.coveredToDate &&
              item.coveredFromDate <= item.coveredToDate
                ? { fromDate: item.coveredFromDate, toDate: item.coveredToDate }
                : null;
            const counts = await ingestBankTransactions(client, {
              companyId,
              actorUserId,
              actorRole: role,
              provider: connector.statementProvider,
              accountName: item.account.account_name,
              currency: item.account.currency,
              syncBatchKey,
              importedAt: startedAt,
              transactions: item.transactions,
              reconcileCoverageWindow,
              syncedProviders: syncedBankProvidersFromRegistry(options.registry),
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
            const earlierUnresolved =
              liveAcc.unresolved_from_date && item.window.fromDate > liveAcc.unresolved_from_date
                ? liveAcc.unresolved_from_date
                : null;
            const nextUnresolved = minIsoDate(earlierUnresolved, newUnresolved);

            await client.query(
              `UPDATE bank_connection_account
               SET cursor_date = CASE
                     WHEN $3::date IS NOT NULL
                     THEN greatest(coalesce(cursor_date, $3::date), $3::date)
                     ELSE cursor_date
                   END,
                   unresolved_from_date = $4::date,
                   backfill_resume_date = $5::date,
                   latest_balance_minor_units = CASE
                     WHEN $6::bigint IS NOT NULL
                       AND (latest_balance_at IS NULL OR $7::timestamptz >= latest_balance_at)
                     THEN $6::bigint
                     ELSE latest_balance_minor_units
                   END,
                   latest_balance_at = CASE
                     WHEN $7::timestamptz IS NOT NULL
                       AND (latest_balance_at IS NULL OR $7::timestamptz >= latest_balance_at)
                     THEN $7::timestamptz
                     ELSE latest_balance_at
                   END
               WHERE company_id = $1 AND id = $2`,
              [
                companyId,
                item.account.id,
                counts.maxProcessedDate,
                nextUnresolved,
                item.nextResumeDate,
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

            if (item.balanceObservations.length) {
              for (const obs of item.balanceObservations) {
                await recordBalanceObservation(client, {
                  companyId,
                  accountId: item.account.id,
                  provider: connection.connector_id,
                  accountName: item.account.account_name,
                  currency: item.account.currency,
                  balanceMinorUnits: obs.minorUnits,
                  observedDate: obs.effectiveDate,
                  observedAtIso: obs.observedAtIso,
                });
              }
            } else if (item.latestBalanceMinorUnits !== null && balanceAt) {
              await recordBalanceObservation(client, {
                companyId,
                accountId: item.account.id,
                provider: connection.connector_id,
                accountName: item.account.account_name,
                currency: item.account.currency,
                balanceMinorUnits: item.latestBalanceMinorUnits,
                observedDate: item.latestBalanceDate ?? null,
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

      return await write(actorUserId, companyId, "bookkeeping.write", async (client) => {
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
            false,
            result.accounts,
            finishedAt.toISOString(),
            historyStartForNew,
          );
        }

        const liveAccounts = await client.query<{
          id: string;
          currency: Currency;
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
          enabledCurrencies.has(batch.currency),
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
      // Never swallow permission denials (rethrow for callers and so scheduled sync pauses to needs-reauth).
      if (error instanceof BankSyncError && error.reason === "insufficient_permission") {
        throw error;
      }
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
      const isRateLimit = error instanceof BankSyncError && error.code === "rate-limit";
      const finishedAt = now();

      try {
        await write(actorUserId, companyId, "bookkeeping.write", async (client) => {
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
            // Treat HTTP 429 bank rate limits separately from hard failures so PSD2 daily fetch caps
            // cool down and retry cleanly instead of permanently pausing a healthy feed in `error`.
            const nextFailures = isRateLimit
              ? row.consecutive_failures
              : row.consecutive_failures + 1;
            const nextStatus: BankConnectionStatus = isAuthFailure
              ? "needs-reauth"
              : isRateLimit
                ? "active"
                : nextFailures >= MAX_CONSECUTIVE_FAILURES
                  ? "error"
                  : "active";
            const nextSyncAt =
              nextStatus === "active"
                ? new Date(
                    finishedAt.getTime() +
                      (isRateLimit ? RATE_LIMIT_COOLDOWN_MINUTES : backoffMinutes(nextFailures)) *
                        60_000,
                  )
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
      } catch (auditError) {
        if (
          auditError instanceof BankSyncError &&
          (auditError.reason === "insufficient_permission" ||
            (triggerKind === "scheduled" && auditError.code === "not-found"))
        ) {
          throw auditError;
        }
        // Best-effort audit record for transient database errors.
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
      if (!input || !isValidConnectorSlug(input.connectorId)) {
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

      // Verify membership, settings.manage permission, and reporting currency BEFORE any outbound HTTP call.
      const reportingCurrency = await readOnly(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "settings.manage")) {
          throw forbidden(companyId);
        }
        const res = await client.query<{ reporting_currency: string }>(
          "SELECT reporting_currency FROM company WHERE id = $1",
          [companyId],
        );
        const raw = res.rows[0]?.reporting_currency;
        return isCurrency(raw) ? raw : ("GBP" as Currency);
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

      await write(userId, companyId, "settings.manage", async (client) => {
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
          connector.dataKind === "bank-transactions",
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

      const existing = await readOnly(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "settings.manage")) {
          throw forbidden(companyId);
        }
        const companyRes = await client.query<{ reporting_currency: string }>(
          "SELECT reporting_currency FROM company WHERE id = $1",
          [companyId],
        );
        const rawCur = companyRes.rows[0]?.reporting_currency;
        const reportingCurrency: Currency = isCurrency(rawCur) ? rawCur : "GBP";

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

      await write(userId, companyId, "settings.manage", async (client) => {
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
          connector.dataKind === "bank-transactions",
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

    async listOAuthInstitutions(
      userId: string,
      companyId: string,
      connectorId: BankConnectorId,
      countryCode: string,
    ): Promise<OAuthInstitutionView[]> {
      if (!isValidConnectorSlug(connectorId)) {
        throw new BankSyncError("validation", "Choose a supported Open Banking connector.");
      }
      const cc = typeof countryCode === "string" ? countryCode.trim().toUpperCase() : "";
      if (!isOAuthCountryCode(cc)) {
        throw new BankSyncError("validation", "Choose a valid two-letter country code.");
      }
      // Verify membership and settings.manage permission before any outbound HTTP call.
      await readOnly(userId, companyId, async (_client, role) => {
        if (!hasCompanyPermission(role, "settings.manage")) {
          throw forbidden(companyId);
        }
      });
      const connector = getBankConnector(connectorId, options.registry);
      if (connector.authKind !== "oauth") {
        throw new BankSyncError(
          "validation",
          `${connector.descriptor.name} uses an API token rather than OAuth.`,
        );
      }
      return connector.listInstitutions(cc, fetcher, now);
    },

    async startOAuthConnection(
      userId: string,
      companyId: string,
      input: StartOAuthFeedInput,
    ): Promise<{ authUrl: string }> {
      if (!input || !isValidConnectorSlug(input.connectorId)) {
        throw new BankSyncError("validation", "Choose a supported Open Banking connector.");
      }
      const institutionId =
        typeof input.institutionId === "string" ? input.institutionId.trim() : "";
      if (!institutionId || institutionId.length > 200) {
        throw new BankSyncError("validation", "Choose a bank to connect.");
      }
      const countryCode =
        typeof input.countryCode === "string" ? input.countryCode.trim().toUpperCase() : "";
      if (!isOAuthCountryCode(countryCode)) {
        throw new BankSyncError("validation", "Choose a valid two-letter country code.");
      }
      const psuType: OAuthPsuType = input.psuType === undefined ? "business" : input.psuType;
      if (!isOAuthPsuType(psuType)) {
        throw new BankSyncError("validation", "Choose either a business or personal bank account.");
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
      const requestedLabel =
        typeof input.displayName === "string" && input.displayName.trim()
          ? input.displayName.trim().slice(0, 120)
          : null;

      await readOnly(userId, companyId, async (_client, role) => {
        if (!hasCompanyPermission(role, "settings.manage")) {
          throw forbidden(companyId);
        }
      });
      const connector = getBankConnector(input.connectorId, options.registry);
      if (connector.authKind !== "oauth") {
        throw new BankSyncError(
          "validation",
          `${connector.descriptor.name} uses an API token rather than OAuth.`,
        );
      }

      const redirectUrl = resolveOAuthCallbackUrl(input.connectorId, options.appBaseUrl);
      const state = randomBytes(32).toString("base64url");
      const stateHash = hashOAuthState(state);

      const maxConsentSeconds =
        typeof input.maximumConsentValiditySeconds === "number" &&
        Number.isFinite(input.maximumConsentValiditySeconds) &&
        input.maximumConsentValiditySeconds > 0
          ? Math.max(
              3600,
              Math.min(365 * 24 * 60 * 60, Math.trunc(input.maximumConsentValiditySeconds)),
            )
          : null;

      const started = await connector.startAuthorization(
        {
          institutionId,
          countryCode,
          psuType,
          redirectUrl,
          state,
          maximumConsentValiditySeconds: maxConsentSeconds ?? undefined,
        },
        fetcher,
        now,
      );

      const createdAt = now();
      const expiresAt = new Date(createdAt.getTime() + OAUTH_STATE_TTL_MINUTES * 60_000);
      await write(userId, companyId, "settings.manage", async (client) => {
        await client.query("DELETE FROM bank_oauth_state WHERE expires_at <= $1", [createdAt]);
        await client.query(
          `INSERT INTO bank_oauth_state (
             state_hash, company_id, user_id, connector_id, connection_id,
             institution_id, country_code, psu_type, display_name,
             initial_sync_days, maximum_consent_validity_seconds, expires_at, created_at
           ) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            stateHash,
            companyId,
            userId,
            input.connectorId,
            institutionId,
            countryCode,
            psuType,
            requestedLabel,
            initialSyncDays,
            maxConsentSeconds,
            expiresAt,
            createdAt,
          ],
        );
      });

      return { authUrl: started.authUrl };
    },

    async startOAuthReconnect(
      userId: string,
      companyId: string,
      connectionId: string,
    ): Promise<{ authUrl: string }> {
      const existing = await readOnly(userId, companyId, async (client, role) => {
        if (!hasCompanyPermission(role, "settings.manage")) {
          throw forbidden(companyId);
        }
        const res = await client.query<{
          id: string;
          connector_id: BankConnectorId;
          auth_kind: BankConnectorAuthKind;
          display_name: string;
          credentials_revision: number;
          initial_sync_days: number;
          metadata: Record<string, unknown> | null;
        }>(
          `SELECT id, connector_id, auth_kind, display_name, credentials_revision,
                  initial_sync_days, metadata
           FROM bank_connection
           WHERE company_id = $1 AND id = $2 AND status <> 'disconnected'`,
          [companyId, connectionId],
        );
        const row = res.rows[0];
        if (!row) throw new BankSyncError("not-found", "Connected bank feed not found.");
        return row;
      });

      const connector = getBankConnector(existing.connector_id, options.registry);
      if (connector.authKind !== "oauth") {
        throw new BankSyncError(
          "validation",
          `${connector.descriptor.name} uses an API token rather than OAuth.`,
        );
      }

      const meta = existing.metadata ?? {};
      const institutionId =
        typeof meta.aspspName === "string" && meta.aspspName.trim()
          ? meta.aspspName.trim()
          : existing.display_name;
      const countryCode =
        typeof meta.aspspCountry === "string" && isOAuthCountryCode(meta.aspspCountry)
          ? meta.aspspCountry
          : "GB";
      const psuType: OAuthPsuType = isOAuthPsuType(meta.psuType) ? meta.psuType : "business";
      const maxConsent =
        typeof meta.maximumConsentValiditySeconds === "number" &&
        Number.isFinite(meta.maximumConsentValiditySeconds) &&
        meta.maximumConsentValiditySeconds > 0
          ? meta.maximumConsentValiditySeconds
          : undefined;

      const redirectUrl = resolveOAuthCallbackUrl(existing.connector_id, options.appBaseUrl);
      const state = randomBytes(32).toString("base64url");
      const stateHash = hashOAuthState(state);

      const started = await connector.startAuthorization(
        {
          institutionId,
          countryCode,
          psuType,
          redirectUrl,
          state,
          maximumConsentValiditySeconds: maxConsent,
        },
        fetcher,
        now,
      );

      const createdAt = now();
      const expiresAt = new Date(createdAt.getTime() + OAUTH_STATE_TTL_MINUTES * 60_000);
      await write(userId, companyId, "settings.manage", async (client) => {
        const live = await client.query<{ id: string; credentials_revision: number }>(
          `SELECT id, credentials_revision FROM bank_connection
           WHERE company_id = $1 AND id = $2 AND status <> 'disconnected'`,
          [companyId, connectionId],
        );
        const liveRow = live.rows[0];
        if (!liveRow) {
          throw new BankSyncError("not-found", "Connected bank feed not found.");
        }
        if (liveRow.credentials_revision !== existing.credentials_revision) {
          throw new BankSyncError(
            "conflict",
            "This bank connection was updated while starting renewal. Refresh and try again.",
          );
        }
        await client.query("DELETE FROM bank_oauth_state WHERE expires_at <= $1", [createdAt]);
        await client.query(
          `INSERT INTO bank_oauth_state (
             state_hash, company_id, user_id, connector_id, connection_id,
             expected_credentials_revision, institution_id, country_code, psu_type, display_name,
             initial_sync_days, maximum_consent_validity_seconds, expires_at, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,$11,$12,$13)`,
          [
            stateHash,
            companyId,
            userId,
            existing.connector_id,
            connectionId,
            existing.credentials_revision,
            institutionId,
            countryCode,
            psuType,
            existing.initial_sync_days,
            maxConsent ?? null,
            expiresAt,
            createdAt,
          ],
        );
      });

      return { authUrl: started.authUrl };
    },

    async abortOAuthState(
      userId: string,
      connectorId: BankConnectorId,
      rawState: string,
    ): Promise<{ companyId: string } | null> {
      const state = typeof rawState === "string" ? rawState.trim() : "";
      if (!state || !isValidConnectorSlug(connectorId)) return null;
      const stateHash = hashOAuthState(state);
      const consumedAt = now();
      const res = await database.query<{ company_id: string }>(
        `UPDATE bank_oauth_state s
         SET consumed_at = $4
         FROM company_member m
         WHERE s.state_hash = $1
           AND s.user_id = $2
           AND s.connector_id = $3
           AND s.consumed_at IS NULL
           AND s.expires_at > $4
           AND m.company_id = s.company_id
           AND m.user_id = s.user_id
         RETURNING s.company_id`,
        [stateHash, userId, connectorId, consumedAt],
      );
      const row = res.rows[0];
      return row ? { companyId: row.company_id } : null;
    },

    async completeOAuthCallback(
      userId: string,
      connectorId: BankConnectorId,
      input: { code: string; state: string },
    ): Promise<{
      companyId: string;
      connection: BankConnectionView;
      sync: BankSyncResultView;
      isReconnect: boolean;
    }> {
      if (!isValidConnectorSlug(connectorId)) {
        throw new BankSyncError("validation", "Unsupported Open Banking connector.");
      }
      const code = typeof input.code === "string" ? input.code.trim() : "";
      const state = typeof input.state === "string" ? input.state.trim() : "";
      if (!code || !state) {
        throw new BankSyncError(
          "validation",
          "Missing authorisation code or state from the bank redirect.",
          undefined,
          "invalid_callback",
        );
      }

      // 1) Atomically consume the single-use OAuth state and verify active company membership FIRST
      //    so configuration errors still route back to the verified company's bank-accounts page.
      const stateHash = hashOAuthState(state);
      const claimTime = now();
      const claimClient = await database.connect();
      let claimedState: {
        company_id: string;
        connection_id: string | null;
        expected_credentials_revision: number | null;
        institution_id: string;
        country_code: string;
        psu_type: OAuthPsuType;
        display_name: string | null;
        initial_sync_days: number;
        maximum_consent_validity_seconds: number | null;
      } | null = null;
      let existingForReconnect: {
        credentials_revision: number;
        provider_principal_id: string | null;
        initial_sync_days: number;
        sync_interval_minutes: number;
        metadata: Record<string, unknown> | null;
        credentials_encrypted: string | null;
        credentials_iv: string | null;
        credentials_tag: string | null;
        credentials_key_version: number;
        existingAccountIds: Set<string>;
      } | null = null;

      try {
        await claimClient.query("BEGIN");
        const stateRes = await claimClient.query<{
          company_id: string;
          member_role: string;
          connection_id: string | null;
          expected_credentials_revision: number | null;
          institution_id: string;
          country_code: string;
          psu_type: OAuthPsuType;
          display_name: string | null;
          initial_sync_days: number;
          maximum_consent_validity_seconds: number | null;
        }>(
          `UPDATE bank_oauth_state s
           SET consumed_at = $4
           FROM company_member m
           WHERE s.state_hash = $1
             AND s.user_id = $2
             AND s.connector_id = $3
             AND s.consumed_at IS NULL
             AND s.expires_at > $4
             AND m.company_id = s.company_id
             AND m.user_id = s.user_id
           RETURNING s.company_id, m.role AS member_role, s.connection_id,
                     s.expected_credentials_revision, s.institution_id, s.country_code,
                     s.psu_type, s.display_name, s.initial_sync_days,
                     s.maximum_consent_validity_seconds`,
          [stateHash, userId, connectorId, claimTime],
        );
        const claimed = stateRes.rows[0] ?? null;
        if (
          claimed &&
          !hasCompanyPermission(parsePersistedCompanyRole(claimed.member_role), "settings.manage")
        ) {
          throw forbidden(claimed.company_id);
        }
        claimedState = claimed;

        if (claimedState?.connection_id) {
          const connRes = await claimClient.query<{
            credentials_revision: number;
            provider_principal_id: string | null;
            initial_sync_days: number;
            sync_interval_minutes: number;
            metadata: Record<string, unknown> | null;
            credentials_encrypted: string | null;
            credentials_iv: string | null;
            credentials_tag: string | null;
            credentials_key_version: number;
          }>(
            `SELECT credentials_revision, provider_principal_id, initial_sync_days,
                    sync_interval_minutes, metadata,
                    credentials_encrypted, credentials_iv, credentials_tag, credentials_key_version
             FROM bank_connection
             WHERE company_id = $1 AND id = $2 AND status <> 'disconnected'`,
            [claimedState.company_id, claimedState.connection_id],
          );
          const conn = connRes.rows[0];
          if (!conn) {
            throw new BankSyncError(
              "not-found",
              "Connected bank feed not found.",
              claimedState.company_id,
              "invalid_callback",
            );
          }
          // Reject stale renewals immediately if a newer consent renewal already committed.
          if (
            claimedState.expected_credentials_revision !== null &&
            conn.credentials_revision !== claimedState.expected_credentials_revision
          ) {
            throw new BankSyncError(
              "conflict",
              "A newer bank renewal has already been completed for this feed.",
              claimedState.company_id,
              "invalid_callback",
            );
          }
          const accRes = await claimClient.query<{ external_account_id: string }>(
            `SELECT external_account_id
             FROM bank_connection_account
             WHERE company_id = $1 AND connection_id = $2 AND removed_at IS NULL`,
            [claimedState.company_id, claimedState.connection_id],
          );
          existingForReconnect = {
            ...conn,
            existingAccountIds: new Set(accRes.rows.map((r) => r.external_account_id)),
          };
        }
        await claimClient.query("COMMIT");
      } catch (error) {
        await claimClient.query("ROLLBACK");
        throw error;
      } finally {
        claimClient.release();
      }

      if (!claimedState) {
        throw new BankSyncError(
          "validation",
          "This bank authorisation link has expired or was already used. Start the connection again.",
          undefined,
          "invalid_callback",
        );
      }

      const companyId = claimedState.company_id;
      let connector: ReturnType<typeof getBankConnector>;
      try {
        connector = getBankConnector(connectorId, options.registry);
      } catch (error) {
        if (error instanceof BankSyncError) {
          throw new BankSyncError(
            error.code,
            error.message,
            companyId,
            error.reason ?? "config_error",
          );
        }
        throw new BankSyncError("conflict", sanitizeErrorMessage(error), companyId, "config_error");
      }
      if (connector.authKind !== "oauth") {
        throw new BankSyncError(
          "validation",
          `${connector.descriptor.name} uses an API token rather than OAuth.`,
          companyId,
          "config_error",
        );
      }
      const redirectUrl = resolveOAuthCallbackUrl(connectorId, options.appBaseUrl);

      // 2) Exchange the authorisation code with Enable Banking outside any PostgreSQL transaction.
      let completed: Awaited<ReturnType<typeof connector.completeAuthorization>>;
      try {
        completed = await connector.completeAuthorization(
          {
            code,
            state,
            redirectUrl,
            expectedInstitutionId: claimedState.institution_id,
            expectedCountryCode: claimedState.country_code,
            expectedPsuType: claimedState.psu_type,
          },
          fetcher,
          now,
        );
      } catch (error) {
        if (error instanceof BankSyncError) {
          throw new BankSyncError(
            error.code,
            error.message,
            companyId,
            error.reason ?? (error.code === "auth" ? "auth_failed" : "provider_error"),
          );
        }
        throw new BankSyncError(
          "conflict",
          sanitizeErrorMessage(error),
          companyId,
          "provider_error",
        );
      }

      const isReconnect = Boolean(claimedState.connection_id);
      const connectionId = claimedState.connection_id ?? randomUUID();

      // 3) Commit the new or renewed connection under company FOR UPDATE; revoke new session on failure.
      let oldCredentialsToRevoke: Record<string, unknown> | null = null;
      try {
        if (isReconnect && existingForReconnect) {
          if (
            existingForReconnect.provider_principal_id &&
            completed.principalId &&
            completed.principalId !== existingForReconnect.provider_principal_id
          ) {
            throw new BankSyncError(
              "conflict",
              "This authorisation belongs to a different bank or account type. Connect it as a new feed instead.",
              companyId,
              "account_mismatch",
            );
          }
          if (existingForReconnect.existingAccountIds.size > 0) {
            const hasOverlap = completed.accounts.some((acc) =>
              existingForReconnect.existingAccountIds.has(acc.externalAccountId),
            );
            if (!hasOverlap) {
              throw new BankSyncError(
                "conflict",
                "The renewed authorisation did not include any of the accounts on this feed. Connect it as a new feed instead.",
                companyId,
                "account_mismatch",
              );
            }
          }

          if (
            existingForReconnect.credentials_encrypted &&
            existingForReconnect.credentials_iv &&
            existingForReconnect.credentials_tag
          ) {
            try {
              oldCredentialsToRevoke = decryptCredentials<Record<string, unknown>>(
                {
                  ciphertext: existingForReconnect.credentials_encrypted,
                  iv: existingForReconnect.credentials_iv,
                  tag: existingForReconnect.credentials_tag,
                  keyVersion: existingForReconnect.credentials_key_version,
                },
                companyId,
                connectorId,
                connectionId,
                options.encryptionSecret,
                options.keyRing ? { keyRing: options.keyRing } : undefined,
              );
            } catch {
              oldCredentialsToRevoke = null;
            }
          }

          const encrypted = encryptCredentials(
            completed.credentials,
            companyId,
            connectorId,
            connectionId,
            options.encryptionSecret,
            options.keyRing ? { keyRing: options.keyRing } : undefined,
          );
          const updatedAt = now();
          const historyStartDate = computeHistoryStartDate(
            updatedAt.toISOString().slice(0, 10),
            existingForReconnect.initial_sync_days,
          );
          const nextSyncAt = new Date(
            updatedAt.getTime() + existingForReconnect.sync_interval_minutes * 60_000,
          );
          const consentExpiresAt = completed.consentExpiresAt
            ? new Date(completed.consentExpiresAt)
            : null;
          const mergedMetadata = {
            ...(existingForReconnect.metadata ?? {}),
            ...(completed.metadata ?? {}),
            ...(claimedState.maximum_consent_validity_seconds
              ? { maximumConsentValiditySeconds: claimedState.maximum_consent_validity_seconds }
              : {}),
          };

          await write(userId, companyId, "settings.manage", async (client) => {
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
            const expectedRevision =
              claimedState.expected_credentials_revision ??
              existingForReconnect.credentials_revision;
            if (liveConn.credentials_revision !== expectedRevision) {
              throw new BankSyncError(
                "conflict",
                "Another renewal completed while this bank authorisation was finishing. Refresh and check your connection.",
                companyId,
                "invalid_callback",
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
                   metadata = $8::jsonb,
                   consent_expires_at = $9,
                   status = 'active',
                   consecutive_failures = 0,
                   last_error = NULL,
                   next_sync_at = $10,
                   lease_token = NULL,
                   lease_expires_at = NULL,
                   created_by = $11,
                   updated_at = $12
               WHERE company_id = $1 AND id = $2 AND status <> 'disconnected' AND credentials_revision = $13`,
              [
                companyId,
                connectionId,
                encrypted.ciphertext,
                encrypted.iv,
                encrypted.tag,
                encrypted.keyVersion,
                completed.principalId ?? null,
                JSON.stringify(mergedMetadata),
                consentExpiresAt,
                nextSyncAt,
                userId,
                updatedAt,
                existingForReconnect.credentials_revision,
              ],
            );
            await upsertDiscoveredAccounts(
              client,
              companyId,
              connectionId,
              connectorId,
              connector.dataKind === "bank-transactions",
              completed.accounts,
              updatedAt.toISOString(),
              historyStartDate,
            );
            const activeExtIds = completed.accounts.map((a) => a.externalAccountId);
            await client.query(
              `UPDATE bank_connection_account
               SET removed_at = $3, sync_enabled = false
               WHERE company_id = $1 AND connection_id = $2
                 AND removed_at IS NULL
                 AND NOT (external_account_id = ANY($4::text[]))`,
              [companyId, connectionId, updatedAt, activeExtIds],
            );
          });
        } else {
          const displayName = (claimedState.display_name || completed.displayName).slice(0, 120);
          const encrypted = encryptCredentials(
            completed.credentials,
            companyId,
            connectorId,
            connectionId,
            options.encryptionSecret,
            options.keyRing ? { keyRing: options.keyRing } : undefined,
          );
          const createdAt = now();
          const historyStartDate = computeHistoryStartDate(
            createdAt.toISOString().slice(0, 10),
            claimedState.initial_sync_days,
          );
          const nextSyncAt = new Date(
            createdAt.getTime() + DEFAULT_OAUTH_SYNC_INTERVAL_MINUTES * 60_000,
          );
          const consentExpiresAt = completed.consentExpiresAt
            ? new Date(completed.consentExpiresAt)
            : null;

          const initialMetadata = {
            ...(completed.metadata ?? {}),
            ...(claimedState.maximum_consent_validity_seconds
              ? { maximumConsentValiditySeconds: claimedState.maximum_consent_validity_seconds }
              : {}),
          };

          await write(userId, companyId, "settings.manage", async (client) => {
            await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
            await client.query(
              `INSERT INTO bank_connection (
                 id, company_id, connector_id, display_name, auth_kind, status,
                 credentials_encrypted, credentials_iv, credentials_tag, credentials_key_version,
                 credentials_revision, provider_principal_id, initial_sync_days,
                 metadata, consent_expires_at, sync_interval_minutes, next_sync_at,
                 created_by, created_at, updated_at
               ) VALUES ($1,$2,$3,$4,'oauth','active',$5,$6,$7,$8,1,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$16)`,
              [
                connectionId,
                companyId,
                connectorId,
                displayName,
                encrypted.ciphertext,
                encrypted.iv,
                encrypted.tag,
                encrypted.keyVersion,
                completed.principalId ?? null,
                claimedState.initial_sync_days,
                JSON.stringify(initialMetadata),
                consentExpiresAt,
                DEFAULT_OAUTH_SYNC_INTERVAL_MINUTES,
                nextSyncAt,
                userId,
                createdAt,
              ],
            );
            await upsertDiscoveredAccounts(
              client,
              companyId,
              connectionId,
              connectorId,
              connector.dataKind === "bank-transactions",
              completed.accounts,
              createdAt.toISOString(),
              historyStartDate,
            );
          });
        }
      } catch (error) {
        if (connector.revokeSession) {
          await connector.revokeSession(completed.credentials, fetcher, now).catch(() => {});
        }
        if (error instanceof BankSyncCryptoError) {
          throw new BankSyncError("conflict", error.message, companyId, "config_error");
        }
        if (error instanceof BankSyncError) {
          throw new BankSyncError(error.code, error.message, companyId, error.reason);
        }
        throw new BankSyncError("conflict", sanitizeErrorMessage(error), companyId, "unexpected");
      }

      // Best-effort revoke superseded session after renewal commit.
      if (
        oldCredentialsToRevoke &&
        connector.revokeSession &&
        oldCredentialsToRevoke.sessionId !== completed.credentials.sessionId
      ) {
        await connector.revokeSession(oldCredentialsToRevoke, fetcher, now).catch(() => {});
      }

      const sync = await runSyncInternal(
        userId,
        companyId,
        connectionId,
        isReconnect ? "manual" : "initial",
        isReconnect ? undefined : claimedState.initial_sync_days,
      );
      const views = await readOnly(userId, companyId, (client) =>
        queryConnectionViews(client, companyId, connectionId),
      );
      const connection = views[0];
      if (!connection) {
        throw new BankSyncError("not-found", "Connected bank feed could not be loaded.");
      }
      return { companyId, connection, sync, isReconnect };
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
      return write(userId, companyId, "settings.manage", async (client) => {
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
     * For OAuth connections, best-effort revokes the remote bank session after commit.
     */
    async disconnectConnection(
      userId: string,
      companyId: string,
      connectionId: string,
    ): Promise<void> {
      const revokedTarget = await write(userId, companyId, "settings.manage", async (client) => {
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        const existing = await client.query<{
          connector_id: BankConnectorId;
          auth_kind: BankConnectorAuthKind;
          credentials_encrypted: string | null;
          credentials_iv: string | null;
          credentials_tag: string | null;
          credentials_key_version: number;
        }>(
          `SELECT connector_id, auth_kind, credentials_encrypted, credentials_iv,
                  credentials_tag, credentials_key_version
           FROM bank_connection
           WHERE company_id = $1 AND id = $2 AND status <> 'disconnected' FOR UPDATE`,
          [companyId, connectionId],
        );
        const row = existing.rows[0];
        if (!row) {
          throw new BankSyncError("not-found", "Connected bank feed not found.");
        }
        const disconnectedAt = now();
        await client.query(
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
        return row;
      });

      if (
        revokedTarget.auth_kind === "oauth" &&
        revokedTarget.credentials_encrypted &&
        revokedTarget.credentials_iv &&
        revokedTarget.credentials_tag
      ) {
        try {
          const connector = getBankConnector(revokedTarget.connector_id, options.registry);
          if (connector.authKind === "oauth" && connector.revokeSession) {
            const creds = decryptCredentials<Record<string, unknown>>(
              {
                ciphertext: revokedTarget.credentials_encrypted,
                iv: revokedTarget.credentials_iv,
                tag: revokedTarget.credentials_tag,
                keyVersion: revokedTarget.credentials_key_version,
              },
              companyId,
              revokedTarget.connector_id,
              connectionId,
              options.encryptionSecret,
              options.keyRing ? { keyRing: options.keyRing } : undefined,
            );
            await connector.revokeSession(creds, fetcher, now);
          }
        } catch {
          // Best-effort remote revocation; local credentials are already destroyed.
        }
      }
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
            [claimTime, leaseToken, leaseUntil, [...attemptedIds]],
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
          // If the original creator is no longer a company member or lost bookkeeping permission,
          // pause auto-sync ONLY if neither the credentials revision nor lease token changed while we were running.
          if (
            error instanceof BankSyncError &&
            (error.code === "not-found" || error.reason === "insufficient_permission")
          ) {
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
