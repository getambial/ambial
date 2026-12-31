import "server-only";

import type { Money } from "@ambial/core/money";
import {
  type VerifiedConnectorCurrency,
  isVerifiedConnectorCurrency,
} from "../../../lib/currencies";
import {
  type AccountSyncTarget,
  BankSyncError,
  type DiscoveredAccount,
  type NormalizedBankTransaction,
  type SyncDateWindow,
  type SyncedAccountResult,
  type TokenBankTransactionConnector,
  type TokenValidationResult,
} from "../types";

const DEFAULT_STARLING_BASE_URL = "https://api.starlingbank.com/api/v2";
const REQUEST_TIMEOUT_MS = 15_000;
const KNOWN_NON_SETTLED_STATUSES = new Set([
  "UPCOMING",
  "UPCOMING_CANCELLED",
  "PENDING",
  "REVERSED",
  "DECLINED",
  "REFUNDED",
  "RETRYING",
  "ACCOUNT_CHECK",
]);

type StarlingAccount = {
  accountUid?: unknown;
  defaultCategory?: unknown;
  currency?: unknown;
  name?: unknown;
  accountType?: unknown;
};

type StarlingAmount = {
  currency?: unknown;
  minorUnits?: unknown;
};

type StarlingBalanceResponse = {
  clearedBalance?: StarlingAmount;
  effectiveBalance?: StarlingAmount;
};

type StarlingAccountHolderResponse = {
  accountHolderUid?: unknown;
};

type StarlingFeedItem = {
  feedItemUid?: unknown;
  amount?: StarlingAmount;
  direction?: unknown;
  status?: unknown;
  transactionTime?: unknown;
  settlementTime?: unknown;
  source?: unknown;
  counterPartyName?: unknown;
  reference?: unknown;
};

function baseUrl(): string {
  const configured = process.env.AMBIAL_STARLING_API_URL?.trim();
  if (!configured) return DEFAULT_STARLING_BASE_URL;
  const normalized = configured.replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production" && !normalized.startsWith("https://")) {
    throw new BankSyncError("validation", "AMBIAL_STARLING_API_URL must use HTTPS in production.");
  }
  return normalized;
}

function validateStarlingTokenFormat(token: string): void {
  if (!token) {
    throw new BankSyncError("validation", "Enter a Starling Bank personal access token.");
  }
  if (/^(rk|sk|pk)_(live|test)_/i.test(token)) {
    throw new BankSyncError(
      "validation",
      "That looks like a Stripe API key rather than a Starling Bank personal access token.",
    );
  }
}

async function starlingGet<T>(path: string, token: string, fetcher: typeof fetch): Promise<T> {
  const response = await fetcher(`${baseUrl()}${path}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
    redirect: "error",
  });
  if (response.status === 401 || response.status === 403) {
    throw new BankSyncError(
      "auth",
      "Starling Bank rejected this access token. Check that it has account:read, balance:read and transaction:read scopes and has not expired.",
    );
  }
  if (!response.ok) {
    throw new BankSyncError(
      "conflict",
      `Starling Bank API returned HTTP ${response.status}. Try syncing again shortly.`,
    );
  }
  return (await response.json()) as T;
}

function parseMinorUnits(amount: StarlingAmount | undefined): {
  currency: VerifiedConnectorCurrency;
  minorUnits: bigint;
} | null {
  if (
    !amount ||
    typeof amount.currency !== "string" ||
    !isVerifiedConnectorCurrency(amount.currency)
  ) {
    return null;
  }
  if (typeof amount.minorUnits !== "number" || !Number.isSafeInteger(amount.minorUnits)) {
    return null;
  }
  return { currency: amount.currency, minorUnits: BigInt(amount.minorUnits) };
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function canonicalTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const datePrefix = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(trimmed);
  if (datePrefix) {
    const year = Number(datePrefix[1]);
    const month = Number(datePrefix[2]);
    const day = Number(datePrefix[3]);
    // Reject impossible calendar dates (such as 2026-02-30) that JavaScript Date silently rolls over.
    if (!isValidCalendarDate(year, month, day)) return null;
  }
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  const iso = parsed.toISOString();
  return iso.slice(0, 10) >= "0001-01-01" ? iso : null;
}

export const starlingConnector: TokenBankTransactionConnector = {
  authKind: "token",
  dataKind: "bank-transactions",
  statementProvider: "starling",
  descriptor: {
    id: "starling",
    name: "Starling Bank",
    authKind: "token",
    dataKind: "bank-transactions",
    available: true,
    tokenPlaceholder: "eyJhbGciOi...",
    setupHint:
      "Create a Personal Access Token in the Starling Developer Portal with account:read, balance:read and transaction:read scopes.",
    docsUrl: "https://developer.starlingbank.com/docs",
  },

  async validateAndDiscover(
    credentials: { token: string },
    fetcher: typeof fetch = fetch,
    _defaultCurrency?: VerifiedConnectorCurrency,
    now: () => Date = () => new Date(),
  ): Promise<TokenValidationResult> {
    const token = credentials.token.trim();
    validateStarlingTokenFormat(token);

    const [payload, holder] = await Promise.all([
      starlingGet<{ accounts?: StarlingAccount[] }>("/accounts", token, fetcher),
      // Optional scope: capture accountHolderUid when permitted so token rotation can verify principal identity.
      starlingGet<StarlingAccountHolderResponse>("/account-holder", token, fetcher).catch(
        () => null,
      ),
    ]);
    if (!Array.isArray(payload?.accounts)) {
      throw new BankSyncError("conflict", "Starling Bank returned an unexpected accounts payload.");
    }
    const rawAccounts = payload.accounts;
    const accounts: DiscoveredAccount[] = [];

    for (const item of rawAccounts) {
      if (
        typeof item.accountUid !== "string" ||
        !item.accountUid.trim() ||
        typeof item.defaultCategory !== "string" ||
        !item.defaultCategory.trim() ||
        typeof item.currency !== "string" ||
        !isVerifiedConnectorCurrency(item.currency)
      ) {
        continue;
      }
      const rawName =
        typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : `Starling ${item.currency}`;
      const accountName = rawName.slice(0, 120);
      let latestBalanceMinorUnits: bigint | null = null;
      let latestBalanceAt: string | null = null;
      try {
        const balance = await starlingGet<StarlingBalanceResponse>(
          `/accounts/${encodeURIComponent(item.accountUid)}/balance`,
          token,
          fetcher,
        );
        const cleared = parseMinorUnits(balance.clearedBalance);
        if (cleared && cleared.currency === item.currency) {
          latestBalanceMinorUnits = cleared.minorUnits;
          latestBalanceAt = now().toISOString();
        }
      } catch (error) {
        if (error instanceof BankSyncError && error.code === "auth") throw error;
      }
      accounts.push({
        externalAccountId: item.accountUid.trim(),
        externalSubId: item.defaultCategory.trim(),
        accountName,
        currency: item.currency,
        latestBalanceMinorUnits,
        latestBalanceAt,
      });
    }

    if (!accounts.length) {
      throw new BankSyncError(
        "validation",
        "No supported GBP, EUR or USD accounts were found on this Starling token.",
      );
    }

    // Disambiguate distinct accounts within the same response; company-wide collision safety is also enforced in store.
    const counts = new Map<string, number>();
    for (const acc of accounts) {
      const key = `${acc.accountName}\0${acc.currency}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const acc of accounts) {
      const key = `${acc.accountName}\0${acc.currency}`;
      if ((counts.get(key) ?? 0) > 1) {
        const suffix = ` (${acc.externalAccountId.slice(0, 6)})`;
        acc.accountName = `${acc.accountName.slice(0, 120 - suffix.length)}${suffix}`;
      }
    }

    const holderUid =
      typeof holder?.accountHolderUid === "string" && holder.accountHolderUid.trim()
        ? holder.accountHolderUid.trim()
        : null;

    return {
      displayName:
        accounts.length === 1 ? (accounts[0]?.accountName ?? "Starling Bank") : "Starling Bank",
      principalId: holderUid ? `starling-holder:${holderUid}` : null,
      accounts,
    };
  },

  async syncAccount(
    credentials: { token: string },
    account: AccountSyncTarget,
    window: SyncDateWindow,
    fetcher: typeof fetch = fetch,
    now: () => Date = () => new Date(),
  ): Promise<SyncedAccountResult> {
    const token = credentials.token.trim();
    validateStarlingTokenFormat(token);
    const minTs = `${window.fromDate}T00:00:00.000Z`;
    const maxTs = `${window.toDate}T23:59:59.999Z`;
    // Query Starling's settlement-time endpoint so delayed card settlements are never missed once creation time ages out.
    const feedPath =
      `/feed/account/${encodeURIComponent(account.externalAccountId)}` +
      `/settled-transactions-between?minTransactionTimestamp=${encodeURIComponent(minTs)}` +
      `&maxTransactionTimestamp=${encodeURIComponent(maxTs)}`;

    // Fetch settled transactions FIRST, then sample cleared balance AFTER and capture its actual observation time.
    const feed = await starlingGet<{ feedItems?: StarlingFeedItem[] }>(feedPath, token, fetcher);
    let balanceObservedAt: string | null = null;
    const balance = await starlingGet<StarlingBalanceResponse>(
      `/accounts/${encodeURIComponent(account.externalAccountId)}/balance`,
      token,
      fetcher,
    )
      .then((res) => {
        balanceObservedAt = now().toISOString();
        return res;
      })
      .catch((error) => {
        if (error instanceof BankSyncError && error.code === "auth") throw error;
        return null;
      });

    if (!Array.isArray(feed?.feedItems)) {
      throw new BankSyncError("conflict", "Starling Bank returned an unexpected feed payload.");
    }

    const transactions: NormalizedBankTransaction[] = [];
    const warnings: string[] = [];
    let unresolvedFromDate: string | null = null;
    const markUnresolved = (date: string | null) => {
      const candidate = date ?? window.fromDate;
      if (!unresolvedFromDate || candidate < unresolvedFromDate) {
        unresolvedFromDate = candidate;
      }
    };

    for (const item of feed.feedItems) {
      if (typeof item.status !== "string" || !item.status.trim()) {
        warnings.push("Skipped a malformed Starling feed item missing its status.");
        markUnresolved(null);
        continue;
      }
      if (item.status !== "SETTLED") {
        if (!KNOWN_NON_SETTLED_STATUSES.has(item.status)) {
          warnings.push(`Skipped Starling feed item with unrecognised status "${item.status}".`);
          markUnresolved(null);
        }
        continue;
      }

      // If settlementTime is present but invalid, do NOT silently fall back to transactionTime
      // (which could exclude a delayed settlement outside the window).
      const hasSettlementTime = item.settlementTime !== undefined && item.settlementTime !== null;
      const parsedSettlement = hasSettlementTime ? canonicalTimestamp(item.settlementTime) : null;
      if (hasSettlementTime && !parsedSettlement) {
        const uid = typeof item.feedItemUid === "string" ? item.feedItemUid.trim() : "unknown";
        warnings.push(
          `Skipped settled Starling transaction ${uid} with an invalid settlement timestamp.`,
        );
        markUnresolved(null);
        continue;
      }
      const bookedAt = parsedSettlement ?? canonicalTimestamp(item.transactionTime);
      const completedDate = bookedAt ? bookedAt.slice(0, 10) : null;

      if (typeof item.feedItemUid !== "string" || !item.feedItemUid.trim()) {
        warnings.push("Skipped a malformed settled Starling transaction missing an identifier.");
        markUnresolved(completedDate);
        continue;
      }
      const parsedAmount = parseMinorUnits(item.amount);
      if (!parsedAmount || parsedAmount.currency !== account.currency) {
        warnings.push(
          `Skipped settled Starling transaction ${item.feedItemUid.trim()} because its amount or currency did not match ${account.currency}.`,
        );
        markUnresolved(completedDate);
        continue;
      }
      // Directional Starling feed item amounts must be strictly positive; negative magnitudes would invert sign.
      if (parsedAmount.minorUnits <= 0n) {
        warnings.push(
          `Skipped settled Starling transaction ${item.feedItemUid.trim()} with a non-positive amount.`,
        );
        markUnresolved(completedDate);
        continue;
      }
      if (item.direction !== "IN" && item.direction !== "OUT") {
        warnings.push(
          `Skipped settled Starling transaction ${item.feedItemUid.trim()} with an unrecognised direction.`,
        );
        markUnresolved(completedDate);
        continue;
      }
      if (!completedDate || !bookedAt) {
        warnings.push(
          `Skipped settled Starling transaction ${item.feedItemUid.trim()} with an invalid timestamp.`,
        );
        markUnresolved(null);
        continue;
      }
      // Enforce both lower and upper calendar date bounds for the requested window.
      if (completedDate < window.fromDate || completedDate > window.toDate) continue;

      const signedMinor =
        item.direction === "OUT" ? -parsedAmount.minorUnits : parsedAmount.minorUnits;
      const counterParty =
        typeof item.counterPartyName === "string" ? item.counterPartyName.trim() : "";
      const reference = typeof item.reference === "string" ? item.reference.trim() : "";
      const source = typeof item.source === "string" ? item.source.trim() : "";
      const description = counterParty || reference || source || "Starling transaction";

      transactions.push({
        externalId: item.feedItemUid.trim(),
        completedDate,
        bookedAt,
        amount: { currency: account.currency, minorUnits: signedMinor } satisfies Money,
        description: description.slice(0, 200),
        reference: reference.slice(0, 200),
        balanceAfter: null,
      });
    }

    const cleared = balance ? parseMinorUnits(balance.clearedBalance) : null;
    const hasCleared = Boolean(cleared && cleared.currency === account.currency);
    return {
      transactions: transactions.sort(
        (a, b) =>
          a.completedDate.localeCompare(b.completedDate) ||
          (a.bookedAt ?? "").localeCompare(b.bookedAt ?? "") ||
          a.externalId.localeCompare(b.externalId),
      ),
      latestBalanceMinorUnits: hasCleared && cleared ? cleared.minorUnits : null,
      latestBalanceAt: hasCleared ? balanceObservedAt : null,
      ...(warnings.length ? { warnings } : {}),
      ...(unresolvedFromDate ? { unresolvedFromDate } : {}),
    };
  },
};
