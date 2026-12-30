import "server-only";

import { serializeMoney } from "@ambial/core/money";
import { type AppCurrency, isAppCurrency } from "../../../lib/currencies";
import type { StripePayoutActivityItem } from "../../../lib/stripe-payouts";
import type { ParsedStripePayoutBatch } from "../../imports/stripe/read-payouts";
import {
  BankSyncError,
  type DiscoveredAccount,
  type SyncDateWindow,
  type SyncedPayoutBatchesResult,
  type TokenPayoutBatchConnector,
  type TokenValidationResult,
} from "../types";

const DEFAULT_STRIPE_BASE_URL = "https://api.stripe.com/v1";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PAGES = 25;

type StripeBalanceEntry = {
  currency?: unknown;
  amount?: unknown;
};

type StripeBalanceResponse = {
  available?: StripeBalanceEntry[];
  pending?: StripeBalanceEntry[];
};

type StripePayoutObject = {
  id?: unknown;
  amount?: unknown;
  currency?: unknown;
  arrival_date?: unknown;
  status?: unknown;
};

type StripeBalanceTransactionObject = {
  id?: unknown;
  amount?: unknown;
  fee?: unknown;
  net?: unknown;
  currency?: unknown;
  created?: unknown;
  type?: unknown;
  reporting_category?: unknown;
  description?: unknown;
};

type StripeListResponse<T> = {
  data?: T[];
  has_more?: boolean;
};

function baseUrl(): string {
  const configured = process.env.AMBIAL_STRIPE_API_URL?.trim();
  return configured ? configured.replace(/\/+$/, "") : DEFAULT_STRIPE_BASE_URL;
}

function normalizeCurrency(raw: unknown): AppCurrency | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  return isAppCurrency(upper) ? upper : null;
}

function unixSecondsToIsoDate(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const parsed = new Date(value * 1000);
  if (!Number.isFinite(parsed.getTime())) return null;
  const iso = parsed.toISOString().slice(0, 10);
  return iso >= "0001-01-01" ? iso : null;
}

function isoDateToUnixStart(isoDate: string): number {
  return Math.floor(Date.parse(`${isoDate}T00:00:00.000Z`) / 1000);
}

function isoDateToUnixEnd(isoDate: string): number {
  return Math.floor(Date.parse(`${isoDate}T23:59:59.999Z`) / 1000);
}

async function stripeGet<T>(path: string, apiKey: string, fetcher: typeof fetch): Promise<T> {
  const response = await fetcher(`${baseUrl()}${path}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
    redirect: "error",
  });
  if (response.status === 401 || response.status === 403) {
    throw new BankSyncError(
      "auth",
      "Stripe rejected this API key. Check that it is a valid read-only key with Balance, Payouts and Balance Transactions permissions.",
    );
  }
  if (!response.ok) {
    throw new BankSyncError(
      "conflict",
      `Stripe API returned HTTP ${response.status}. Try syncing again shortly.`,
    );
  }
  return (await response.json()) as T;
}

async function stripeListAll<T extends { id?: unknown }>(
  basePath: string,
  apiKey: string,
  fetcher: typeof fetch,
): Promise<T[]> {
  const all: T[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const separator = basePath.includes("?") ? "&" : "?";
    const cursor = startingAfter ? `&starting_after=${encodeURIComponent(startingAfter)}` : "";
    const result = await stripeGet<StripeListResponse<T>>(
      `${basePath}${separator}limit=100${cursor}`,
      apiKey,
      fetcher,
    );
    const items = Array.isArray(result.data) ? result.data : [];
    all.push(...items);
    if (!result.has_more) return all;
    const lastId = items.at(-1)?.id;
    if (typeof lastId !== "string" || !lastId) {
      throw new BankSyncError(
        "conflict",
        "Stripe returned a paginated response without a cursor ID.",
      );
    }
    startingAfter = lastId;
  }
  throw new BankSyncError(
    "conflict",
    "Too many Stripe records in a single sync window. Try syncing a shorter date range.",
  );
}

function accountsFromBalance(
  balance: StripeBalanceResponse,
  defaultCurrency: AppCurrency = "GBP",
): DiscoveredAccount[] {
  const byCurrency = new Map<AppCurrency, bigint>();
  for (const entry of Array.isArray(balance.available) ? balance.available : []) {
    const currency = normalizeCurrency(entry.currency);
    if (!currency || typeof entry.amount !== "number" || !Number.isSafeInteger(entry.amount)) {
      continue;
    }
    byCurrency.set(currency, (byCurrency.get(currency) ?? 0n) + BigInt(entry.amount));
  }
  if (byCurrency.size === 0) {
    for (const entry of Array.isArray(balance.pending) ? balance.pending : []) {
      const currency = normalizeCurrency(entry.currency);
      if (currency && !byCurrency.has(currency)) byCurrency.set(currency, 0n);
    }
  }
  if (byCurrency.size === 0) {
    byCurrency.set(defaultCurrency, 0n);
  }
  return [...byCurrency.entries()].map(([currency, amount]) => ({
    externalAccountId: `stripe-balance-${currency.toLowerCase()}`,
    externalSubId: null,
    accountName: `Stripe ${currency}`,
    currency,
    latestBalanceMinorUnits: amount,
    latestBalanceAt: null,
  }));
}

export const stripeConnector: TokenPayoutBatchConnector = {
  authKind: "token",
  dataKind: "payout-batches",
  descriptor: {
    id: "stripe",
    name: "Stripe",
    authKind: "token",
    dataKind: "payout-batches",
    available: true,
    tokenPlaceholder: "rk_live_...",
    setupHint:
      "Create a restricted read-only key in Stripe with Balance, Payouts and Balance Transactions read permissions.",
    docsUrl: "https://docs.stripe.com/keys#create-restricted-api-secret-key",
  },

  async validateAndDiscover(
    credentials: { token: string },
    fetcher: typeof fetch = fetch,
    defaultCurrency: AppCurrency = "GBP",
  ): Promise<TokenValidationResult> {
    const apiKey = credentials.token.trim();
    if (!apiKey || (!apiKey.startsWith("rk_live_") && !apiKey.startsWith("rk_test_"))) {
      throw new BankSyncError(
        "validation",
        "Enter a Stripe restricted read-only key (starting with rk_live_ or rk_test_).",
      );
    }
    const balance = await stripeGet<StripeBalanceResponse>("/balance", apiKey, fetcher);
    return {
      displayName: apiKey.startsWith("rk_test_") ? "Stripe (Test)" : "Stripe",
      accounts: accountsFromBalance(balance, defaultCurrency),
    };
  },

  async syncPayoutBatches(
    credentials: { token: string },
    window: SyncDateWindow,
    fetcher: typeof fetch = fetch,
    defaultCurrency: AppCurrency = "GBP",
  ): Promise<SyncedPayoutBatchesResult> {
    const apiKey = credentials.token.trim();
    const gte = isoDateToUnixStart(window.fromDate);
    const lte = isoDateToUnixEnd(window.toDate);

    const [balance, payouts] = await Promise.all([
      stripeGet<StripeBalanceResponse>("/balance", apiKey, fetcher).catch((error) => {
        if (error instanceof BankSyncError && error.code === "auth") throw error;
        return null;
      }),
      stripeListAll<StripePayoutObject>(
        `/payouts?status=paid&arrival_date[gte]=${gte}&arrival_date[lte]=${lte}`,
        apiKey,
        fetcher,
      ),
    ]);

    const batches: ParsedStripePayoutBatch[] = [];
    const skippedWarnings: string[] = [];

    for (const payout of payouts) {
      if (payout.status !== "paid") continue;
      if (typeof payout.id !== "string" || !payout.id.trim()) continue;
      const currency = normalizeCurrency(payout.currency);
      if (!currency) continue;
      if (typeof payout.amount !== "number" || !Number.isSafeInteger(payout.amount)) continue;
      const payoutDate = unixSecondsToIsoDate(payout.arrival_date);
      if (!payoutDate) continue;

      const txns = await stripeListAll<StripeBalanceTransactionObject>(
        `/balance_transactions?payout=${encodeURIComponent(payout.id)}`,
        apiKey,
        fetcher,
      );

      let grossSalesMinorUnits = 0n;
      let refundsMinorUnits = 0n;
      let feesMinorUnits = 0n;
      let netMinorUnits = 0n;
      const items: StripePayoutActivityItem[] = [];
      const seenIds = new Set<string>();

      for (const bt of txns) {
        if (typeof bt.id !== "string" || !bt.id.trim() || seenIds.has(bt.id)) continue;
        const category = (
          typeof bt.reporting_category === "string" && bt.reporting_category.trim()
            ? bt.reporting_category.trim()
            : typeof bt.type === "string"
              ? bt.type.trim()
              : ""
        ).toLowerCase();
        // Skip the payout transfer line itself so only underlying sales/refunds/fees are summed.
        if (category === "payout" || bt.type === "payout") continue;
        const btCurrency = normalizeCurrency(bt.currency);
        if (btCurrency !== currency) {
          throw new BankSyncError(
            "conflict",
            `Stripe payout ${payout.id} contains mixed currencies and could not be reconciled.`,
          );
        }
        if (
          typeof bt.amount !== "number" ||
          !Number.isSafeInteger(bt.amount) ||
          typeof bt.fee !== "number" ||
          !Number.isSafeInteger(bt.fee) ||
          typeof bt.net !== "number" ||
          !Number.isSafeInteger(bt.net)
        ) {
          throw new BankSyncError(
            "conflict",
            `Stripe payout ${payout.id} contains non-integer amounts.`,
          );
        }

        const grossMinor = BigInt(bt.amount);
        const feeMinor = BigInt(bt.fee);
        const netMinor = BigInt(bt.net);
        if (grossMinor - feeMinor !== netMinor) {
          throw new BankSyncError(
            "conflict",
            `Stripe balance transaction ${bt.id} does not satisfy gross - fee = net.`,
          );
        }
        seenIds.add(bt.id);

        if (grossMinor >= 0n) grossSalesMinorUnits += grossMinor;
        else refundsMinorUnits += -grossMinor;
        feesMinorUnits += feeMinor;
        netMinorUnits += netMinor;

        items.push({
          balanceTransactionId: bt.id,
          reportingCategory: category || "charge",
          createdDate: unixSecondsToIsoDate(bt.created) ?? payoutDate,
          description: typeof bt.description === "string" ? bt.description.trim() : "",
          gross: serializeMoney({ currency, minorUnits: grossMinor }),
          fee: serializeMoney({ currency, minorUnits: feeMinor }),
          net: serializeMoney({ currency, minorUnits: netMinor }),
        });
      }

      if (!items.length) continue;
      if (netMinorUnits !== BigInt(payout.amount)) {
        throw new BankSyncError(
          "conflict",
          `Stripe payout ${payout.id} net total does not reconcile with its itemised balance transactions.`,
        );
      }
      if (netMinorUnits <= 0n || feesMinorUnits < 0n) {
        skippedWarnings.push(
          `Skipped Stripe payout ${payout.id} (${payoutDate}) because non-positive payouts and negative net fees require manual reconciliation.`,
        );
        continue;
      }

      batches.push({
        payoutId: payout.id,
        payoutDate,
        currency,
        grossSalesMinorUnits,
        refundsMinorUnits,
        feesMinorUnits,
        netMinorUnits,
        transactionCount: items.length,
        items,
      });
    }

    return {
      batches: batches.sort(
        (a, b) => a.payoutDate.localeCompare(b.payoutDate) || a.payoutId.localeCompare(b.payoutId),
      ),
      ...(balance ? { accounts: accountsFromBalance(balance, defaultCurrency) } : {}),
      ...(skippedWarnings.length ? { skippedWarnings } : {}),
    };
  },
};
