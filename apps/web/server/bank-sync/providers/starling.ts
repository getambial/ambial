import "server-only";

import type { Money } from "@ambial/core/money";
import { type AppCurrency, isAppCurrency } from "../../../lib/currencies";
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
const REQUEST_TIMEOUT_MS = 20_000;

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
  return configured ? configured.replace(/\/+$/, "") : DEFAULT_STARLING_BASE_URL;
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
  currency: AppCurrency;
  minorUnits: bigint;
} | null {
  if (!amount || typeof amount.currency !== "string" || !isAppCurrency(amount.currency)) {
    return null;
  }
  if (typeof amount.minorUnits !== "number" || !Number.isSafeInteger(amount.minorUnits)) {
    return null;
  }
  return { currency: amount.currency, minorUnits: BigInt(amount.minorUnits) };
}

function isoDateFromTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  const iso = parsed.toISOString().slice(0, 10);
  return iso >= "0001-01-01" ? iso : null;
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
  ): Promise<TokenValidationResult> {
    const token = credentials.token.trim();
    if (!token) {
      throw new BankSyncError("validation", "Enter a Starling Bank personal access token.");
    }
    const payload = await starlingGet<{ accounts?: StarlingAccount[] }>(
      "/accounts",
      token,
      fetcher,
    );
    const rawAccounts = Array.isArray(payload.accounts) ? payload.accounts : [];
    const accounts: DiscoveredAccount[] = [];

    for (const item of rawAccounts) {
      if (
        typeof item.accountUid !== "string" ||
        !item.accountUid.trim() ||
        typeof item.defaultCategory !== "string" ||
        !item.defaultCategory.trim() ||
        typeof item.currency !== "string" ||
        !isAppCurrency(item.currency)
      ) {
        continue;
      }
      const rawName =
        typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : `Starling ${item.currency}`;
      const accountName = rawName.slice(0, 120);
      let latestBalanceMinorUnits: bigint | null = null;
      const latestBalanceAt: string | null = null;
      try {
        const balance = await starlingGet<StarlingBalanceResponse>(
          `/accounts/${encodeURIComponent(item.accountUid)}/balance`,
          token,
          fetcher,
        );
        const cleared = parseMinorUnits(balance.clearedBalance);
        if (cleared && cleared.currency === item.currency) {
          latestBalanceMinorUnits = cleared.minorUnits;
        }
      } catch (error) {
        if (error instanceof BankSyncError && error.code === "auth") throw error;
      }
      accounts.push({
        externalAccountId: item.accountUid,
        externalSubId: item.defaultCategory,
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

    // Disambiguate distinct accounts that share the same (accountName, currency) so wallets never collide.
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

    return {
      displayName:
        accounts.length === 1 ? (accounts[0]?.accountName ?? "Starling Bank") : "Starling Bank",
      accounts,
    };
  },

  async syncAccount(
    credentials: { token: string },
    account: AccountSyncTarget,
    window: SyncDateWindow,
    fetcher: typeof fetch = fetch,
  ): Promise<SyncedAccountResult> {
    const token = credentials.token.trim();
    if (!account.externalSubId) {
      throw new BankSyncError(
        "conflict",
        "Starling account category ID is missing. Reconnect the Starling feed.",
      );
    }
    const minTs = `${window.fromDate}T00:00:00.000Z`;
    const maxTs = `${window.toDate}T23:59:59.999Z`;
    const feedPath =
      `/feed/account/${encodeURIComponent(account.externalAccountId)}` +
      `/category/${encodeURIComponent(account.externalSubId)}` +
      `/transactions-between?minTransactionTimestamp=${encodeURIComponent(minTs)}` +
      `&maxTransactionTimestamp=${encodeURIComponent(maxTs)}`;

    const [feed, balance] = await Promise.all([
      starlingGet<{ feedItems?: StarlingFeedItem[] }>(feedPath, token, fetcher),
      starlingGet<StarlingBalanceResponse>(
        `/accounts/${encodeURIComponent(account.externalAccountId)}/balance`,
        token,
        fetcher,
      ).catch((error) => {
        if (error instanceof BankSyncError && error.code === "auth") throw error;
        return null;
      }),
    ]);

    const rawItems = Array.isArray(feed.feedItems) ? feed.feedItems : [];
    const transactions: NormalizedBankTransaction[] = [];

    for (const item of rawItems) {
      // Only import settled transactions into the accounting ledger.
      if (item.status !== "SETTLED") continue;
      if (typeof item.feedItemUid !== "string" || !item.feedItemUid.trim()) continue;
      const parsedAmount = parseMinorUnits(item.amount);
      if (!parsedAmount || parsedAmount.currency !== account.currency) continue;
      // Directional Starling feed item amounts must be strictly positive; negative magnitudes would invert sign.
      if (parsedAmount.minorUnits <= 0n) continue;
      if (item.direction !== "IN" && item.direction !== "OUT") continue;

      const completedDate =
        isoDateFromTimestamp(item.settlementTime) ?? isoDateFromTimestamp(item.transactionTime);
      if (!completedDate) continue;
      if (completedDate < window.fromDate) continue;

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
        amount: { currency: account.currency, minorUnits: signedMinor } satisfies Money,
        description: description.slice(0, 200),
        reference: reference.slice(0, 200),
        balanceAfter: null,
      });
    }

    const cleared = balance ? parseMinorUnits(balance.clearedBalance) : null;
    return {
      transactions: transactions.sort(
        (a, b) =>
          a.completedDate.localeCompare(b.completedDate) ||
          a.externalId.localeCompare(b.externalId),
      ),
      latestBalanceMinorUnits:
        cleared && cleared.currency === account.currency ? cleared.minorUnits : null,
      latestBalanceAt: null,
    };
  },
};
