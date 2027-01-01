import "server-only";

import { type Currency, serializeMoney } from "@ambial/core/money";
import { isKnownIso4217Currency } from "../../../lib/currencies";
import type { StripePayoutActivityItem } from "../../../lib/stripe-payouts";
import {
  classifyStripeBalanceActivity,
  type ParsedStripePayoutBatch,
} from "../../imports/stripe/read-payouts";
import { convertStripeApiMinorUnits, parseStripeCurrency } from "../currency-adapter";
import {
  BankSyncError,
  type DiscoveredAccount,
  type SyncDateWindow,
  type SyncedPayoutBatchesResult,
  type TokenPayoutBatchConnector,
  type TokenValidationResult,
} from "../types";

const DEFAULT_STRIPE_BASE_URL = "https://api.stripe.com/v1";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 25;
// Keep worst-case run time (40 * 15s = 10 min) strictly below the 15-minute scheduler lease;
// when the budget is reached, already-reconciled payouts are committed and the remainder resumes next sync.
const MAX_REQUESTS_PER_SYNC = 40;
const KNOWN_NON_PAID_PAYOUT_STATUSES = new Set(["pending", "in_transit", "canceled", "failed"]);

type StripeBalanceEntry = {
  currency?: unknown;
  amount?: unknown;
};

type StripeBalanceResponse = {
  available?: StripeBalanceEntry[];
  pending?: StripeBalanceEntry[];
};

type StripeAccountResponse = {
  id?: unknown;
};

type StripePayoutObject = {
  id?: unknown;
  amount?: unknown;
  currency?: unknown;
  arrival_date?: unknown;
  status?: unknown;
  automatic?: unknown;
  reconciliation_status?: unknown;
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

type RequestBudget = {
  remaining: number;
};

class BudgetExhaustedError extends Error {
  constructor() {
    super("Stripe per-run request budget exhausted.");
  }
}

function baseUrl(): string {
  const configured = process.env.AMBIAL_STRIPE_API_URL?.trim();
  if (!configured) return DEFAULT_STRIPE_BASE_URL;
  const normalized = configured.replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production" && !normalized.startsWith("https://")) {
    throw new BankSyncError("validation", "AMBIAL_STRIPE_API_URL must use HTTPS in production.");
  }
  return normalized;
}

function stripeModeFromKey(apiKey: string): "live" | "test" | null {
  if (apiKey.startsWith("rk_live_")) return "live";
  if (apiKey.startsWith("rk_test_")) return "test";
  return null;
}

function assertAllowedStripeKey(apiKey: string): "live" | "test" {
  const mode = stripeModeFromKey(apiKey);
  if (!mode) {
    throw new BankSyncError(
      "validation",
      "Enter a live Stripe restricted read-only key (starting with rk_live_).",
    );
  }
  if (mode === "test" && process.env.AMBIAL_ALLOW_STRIPE_TEST_KEYS !== "true") {
    throw new BankSyncError(
      "validation",
      "Stripe test keys (rk_test_) are blocked to prevent simulated payouts from entering your accounting books. Use a live rk_live_ key.",
    );
  }
  return mode;
}

function normalizeCurrency(raw: unknown): Currency | null {
  return parseStripeCurrency(raw);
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

async function stripeGet<T>(
  path: string,
  apiKey: string,
  fetcher: typeof fetch,
  budget?: RequestBudget,
): Promise<T> {
  if (budget) {
    if (budget.remaining <= 0) throw new BudgetExhaustedError();
    budget.remaining -= 1;
  }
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
  budget: RequestBudget,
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
      budget,
    );
    if (!Array.isArray(result?.data)) {
      throw new BankSyncError("conflict", "Stripe returned an unexpected list response.");
    }
    const items = result.data;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidStripeCurrencyCode(value: unknown): value is string {
  return typeof value === "string" && isKnownIso4217Currency(value);
}

function accountsFromBalance(
  balance: StripeBalanceResponse | null,
  payoutCurrencies: Iterable<Currency>,
  defaultCurrency: Currency = "GBP",
  observedAtIso: string | null = null,
): DiscoveredAccount[] {
  const byCurrency = new Map<Currency, bigint | null>();
  const invalidCurrencies = new Set<Currency>();
  let hadAnyBalanceEntry = false;
  let hasUnattributableAvailableError = false;
  let hasMalformedPendingEntry = false;
  const hasValidAvailable = Boolean(balance && Array.isArray(balance.available));
  const hasValidPending = Boolean(balance && Array.isArray(balance.pending));
  if (balance) {
    if (hasValidAvailable && Array.isArray(balance.available)) {
      for (const entry of balance.available) {
        hadAnyBalanceEntry = true;
        if (!isPlainObject(entry) || !isValidStripeCurrencyCode(entry.currency)) {
          // A malformed available entry without a recognised ISO 4217 code (e.g. "gpb", "zzz",
          // null, or missing currency) could belong to any currency bucket, so fail closed on all
          // available observations and zero synthesis.
          hasUnattributableAvailableError = true;
          continue;
        }
        const currency = normalizeCurrency(entry.currency);
        if (!currency) continue;
        if (invalidCurrencies.has(currency)) continue;
        const minorUnits = convertStripeApiMinorUnits(entry.amount, currency);
        if (minorUnits === null) {
          invalidCurrencies.add(currency);
          byCurrency.set(currency, null);
          continue;
        }
        byCurrency.set(currency, (byCurrency.get(currency) ?? 0n) + minorUnits);
      }
    }
    if (hasValidPending && Array.isArray(balance.pending)) {
      for (const entry of balance.pending) {
        hadAnyBalanceEntry = true;
        if (!isPlainObject(entry) || !isValidStripeCurrencyCode(entry.currency)) {
          hasMalformedPendingEntry = true;
          continue;
        }
        const currency = normalizeCurrency(entry.currency);
        if (!currency) continue;
        const pendingMinorUnits = convertStripeApiMinorUnits(entry.amount, currency);
        if (pendingMinorUnits === null || !hasValidAvailable || hasUnattributableAvailableError) {
          invalidCurrencies.add(currency);
          byCurrency.set(currency, null);
          continue;
        }
        if (!invalidCurrencies.has(currency) && !byCurrency.has(currency)) {
          byCurrency.set(currency, 0n);
        }
      }
    }
  }
  if (hasUnattributableAvailableError) {
    for (const currency of byCurrency.keys()) {
      byCurrency.set(currency, null);
    }
  }
  for (const currency of payoutCurrencies) {
    if (!byCurrency.has(currency)) byCurrency.set(currency, null);
  }
  const hasValidBalanceArrays =
    hasValidAvailable &&
    hasValidPending &&
    !hasUnattributableAvailableError &&
    !hasMalformedPendingEntry;
  if (byCurrency.size === 0) {
    // Only synthesise a zero balance when Stripe genuinely reported valid empty balance arrays;
    // never fabricate a timestamped zero GBP balance on malformed payloads or unsupported currencies.
    byCurrency.set(defaultCurrency, hasValidBalanceArrays && !hadAnyBalanceEntry ? 0n : null);
  }
  return [...byCurrency.entries()].map(([currency, amount]) => ({
    externalAccountId: `stripe-balance-${currency.toLowerCase()}`,
    externalSubId: null,
    accountName: `Stripe ${currency}`,
    currency,
    latestBalanceMinorUnits: amount,
    latestBalanceAt: amount !== null ? observedAtIso : null,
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
      "Create a live restricted read-only key (rk_live_) in Stripe with Balance, Payouts and Balance Transactions read permissions (plus Account read to enable in-place key rotation).",
    docsUrl: "https://docs.stripe.com/keys#create-restricted-api-secret-key",
  },

  async validateAndDiscover(
    credentials: { token: string },
    fetcher: typeof fetch = fetch,
    defaultCurrency: Currency = "GBP",
    now: () => Date = () => new Date(),
  ): Promise<TokenValidationResult> {
    const apiKey = credentials.token.trim();
    const mode = assertAllowedStripeKey(apiKey);
    let balanceObservedAt: string | null = null;
    const [balance, account] = await Promise.all([
      stripeGet<StripeBalanceResponse>("/balance", apiKey, fetcher).then((res) => {
        balanceObservedAt = now().toISOString();
        return res;
      }),
      // Optional permission: capture Stripe account ID when permitted; without it, key rotation requires a fresh connection.
      stripeGet<StripeAccountResponse>("/account", apiKey, fetcher).catch(() => null),
    ]);
    const accountId =
      typeof account?.id === "string" && account.id.trim().startsWith("acct_")
        ? account.id.trim()
        : null;
    return {
      displayName: mode === "test" ? "Stripe (Test)" : "Stripe",
      principalId: accountId ? `stripe:${mode}:${accountId}` : null,
      accounts: accountsFromBalance(balance, [], defaultCurrency, balanceObservedAt),
      metadata: { stripeMode: mode },
    };
  },

  async syncPayoutBatches(
    credentials: { token: string },
    window: SyncDateWindow,
    fetcher: typeof fetch = fetch,
    defaultCurrency: Currency = "GBP",
    options?: { skipExistingPayoutIds?: ReadonlySet<string>; now?: () => Date },
  ): Promise<SyncedPayoutBatchesResult> {
    const apiKey = credentials.token.trim();
    assertAllowedStripeKey(apiKey);
    const gte = isoDateToUnixStart(window.fromDate);
    const lte = isoDateToUnixEnd(window.toDate);
    const budget: RequestBudget = { remaining: MAX_REQUESTS_PER_SYNC };
    const now = options?.now ?? (() => new Date());
    const skipExistingPayoutIds = options?.skipExistingPayoutIds;

    let payouts: StripePayoutObject[];
    try {
      payouts = await stripeListAll<StripePayoutObject>(
        `/payouts?status=paid&arrival_date[gte]=${gte}&arrival_date[lte]=${lte}`,
        apiKey,
        fetcher,
        budget,
      );
    } catch (error) {
      if (error instanceof BudgetExhaustedError) {
        throw new BankSyncError(
          "conflict",
          "Too many Stripe payout pages in a single sync window. Try syncing a shorter date range.",
        );
      }
      throw error;
    }

    // Fetch balance after payouts and capture actual observation timestamp.
    let balanceObservedAt: string | null = null;
    const balance =
      budget.remaining > 0
        ? await stripeGet<StripeBalanceResponse>("/balance", apiKey, fetcher, budget)
            .then((res) => {
              balanceObservedAt = now().toISOString();
              return res;
            })
            .catch((error) => {
              if (error instanceof BankSyncError && error.code === "auth") throw error;
              return null;
            })
        : null;

    const batches: ParsedStripePayoutBatch[] = [];
    const skippedWarnings: string[] = [];
    const discoveredPayoutCurrencies = new Set<Currency>();
    let unresolvedFromDate: string | null = null;
    let budgetExhausted = false;
    const markUnresolved = (date: string | null) => {
      const candidate = date ?? window.fromDate;
      if (!unresolvedFromDate || candidate < unresolvedFromDate) {
        unresolvedFromDate = candidate;
      }
    };

    // Process oldest-first so if the per-run request budget is reached, earlier payouts commit and
    // `unresolvedFromDate` resumes cleanly from the first unfetched payout on the next sync.
    const sortedPayouts = [...payouts].sort((a, b) => {
      const aDate = typeof a.arrival_date === "number" ? a.arrival_date : 0;
      const bDate = typeof b.arrival_date === "number" ? b.arrival_date : 0;
      if (aDate !== bDate) return aDate - bDate;
      return String(a.id ?? "").localeCompare(String(b.id ?? ""));
    });

    for (const payout of sortedPayouts) {
      if (typeof payout.status !== "string" || !payout.status.trim()) {
        skippedWarnings.push("Skipped a malformed Stripe payout missing its status.");
        markUnresolved(null);
        continue;
      }
      if (payout.status !== "paid") {
        if (!KNOWN_NON_PAID_PAYOUT_STATUSES.has(payout.status)) {
          skippedWarnings.push(
            `Skipped Stripe payout with unrecognised status "${payout.status}".`,
          );
          markUnresolved(null);
        }
        continue;
      }
      if (typeof payout.id !== "string" || !payout.id.trim()) {
        skippedWarnings.push("Skipped a malformed paid Stripe payout missing an identifier.");
        markUnresolved(null);
        continue;
      }
      const payoutId = payout.id.trim();
      const payoutDate = unixSecondsToIsoDate(payout.arrival_date);
      if (!payoutDate) {
        skippedWarnings.push(
          `Skipped Stripe payout ${payoutId} because its arrival date is invalid.`,
        );
        markUnresolved(null);
        continue;
      }
      const currency = normalizeCurrency(payout.currency);
      if (!currency) {
        skippedWarnings.push(
          `Skipped Stripe payout ${payoutId} (${payoutDate}) in unsupported currency.`,
        );
        continue;
      }
      discoveredPayoutCurrencies.add(currency);
      if (typeof payout.amount !== "number" || !Number.isSafeInteger(payout.amount)) {
        skippedWarnings.push(
          `Skipped Stripe payout ${payoutId} (${payoutDate}) with a non-integer amount.`,
        );
        markUnresolved(payoutDate);
        continue;
      }
      const expectedPayoutMinorUnits = convertStripeApiMinorUnits(payout.amount, currency);
      if (expectedPayoutMinorUnits === null) {
        skippedWarnings.push(
          `Skipped Stripe payout ${payoutId} (${payoutDate}) because its ${currency} amount contains a fractional subunit; reconcile manually.`,
        );
        continue;
      }
      // Stripe only provides payout-filtered balance transactions for automatic payouts.
      if (payout.automatic === false || payout.reconciliation_status === "not_applicable") {
        skippedWarnings.push(
          `Skipped manual Stripe payout ${payoutId} (${payoutDate}) because Stripe only itemises automatic payouts. Reconcile manually.`,
        );
        continue;
      }
      // Accept only explicitly ready ("completed") or legacy omitted reconciliation_status;
      // defer "in_progress" and any unknown status so incomplete itemisations are retried safely.
      if (
        payout.reconciliation_status !== undefined &&
        payout.reconciliation_status !== null &&
        payout.reconciliation_status !== "completed"
      ) {
        skippedWarnings.push(
          `Deferred Stripe payout ${payoutId} (${payoutDate}) because Stripe reconciliation status is "${String(payout.reconciliation_status)}".`,
        );
        markUnresolved(payoutDate);
        continue;
      }
      if (skipExistingPayoutIds?.has(payoutId)) {
        continue;
      }

      let txns: StripeBalanceTransactionObject[];
      try {
        txns = await stripeListAll<StripeBalanceTransactionObject>(
          `/balance_transactions?payout=${encodeURIComponent(payoutId)}`,
          apiKey,
          fetcher,
          budget,
        );
      } catch (error) {
        if (error instanceof BudgetExhaustedError) {
          budgetExhausted = true;
          skippedWarnings.push(
            `Reached per-run Stripe request limit at payout ${payoutId} (${payoutDate}); remaining payouts will resume on the next sync.`,
          );
          markUnresolved(payoutDate);
          break;
        }
        throw error;
      }

      let grossSalesMinorUnits = 0n;
      let refundsMinorUnits = 0n;
      let feesMinorUnits = 0n;
      let netMinorUnits = 0n;
      const items: StripePayoutActivityItem[] = [];
      const seenItems = new Map<string, string>();
      let unsupportedReason: string | null = null;

      for (const bt of txns) {
        if (typeof bt.id !== "string" || !bt.id.trim()) {
          throw new BankSyncError(
            "conflict",
            `Stripe payout ${payoutId} contains a balance transaction missing an identifier.`,
          );
        }
        const btId = bt.id.trim();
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
            `Stripe payout ${payoutId} contains mixed currencies and could not be reconciled.`,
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
            `Stripe payout ${payoutId} contains non-integer amounts.`,
          );
        }

        const grossMinor = convertStripeApiMinorUnits(bt.amount, currency);
        const feeMinor = convertStripeApiMinorUnits(bt.fee, currency);
        const netMinor = convertStripeApiMinorUnits(bt.net, currency);
        if (grossMinor === null || feeMinor === null || netMinor === null) {
          unsupportedReason = `fractional ${currency} subunit (${btId})`;
          break;
        }
        if (grossMinor - feeMinor !== netMinor) {
          throw new BankSyncError(
            "conflict",
            `Stripe balance transaction ${btId} does not satisfy gross - fee = net.`,
          );
        }

        const createdDate = unixSecondsToIsoDate(bt.created) ?? payoutDate;
        const description = typeof bt.description === "string" ? bt.description.trim() : "";
        const fingerprint = `${category}|${createdDate}|${description}|${grossMinor}|${feeMinor}|${netMinor}`;
        const prevFingerprint = seenItems.get(btId);
        if (prevFingerprint !== undefined) {
          if (prevFingerprint !== fingerprint) {
            throw new BankSyncError(
              "conflict",
              `Stripe payout ${payoutId} returned conflicting duplicate data for ${btId}.`,
            );
          }
          continue;
        }
        seenItems.set(btId, fingerprint);

        const classified = classifyStripeBalanceActivity(category, grossMinor, feeMinor, netMinor);
        if (!classified) {
          unsupportedReason = `unsupported activity "${category || "unknown"}" (${btId})`;
          break;
        }

        grossSalesMinorUnits += classified.grossSalesMinorUnits;
        refundsMinorUnits += classified.refundsMinorUnits;
        feesMinorUnits += classified.feesMinorUnits;
        netMinorUnits += netMinor;

        items.push({
          balanceTransactionId: btId,
          reportingCategory: category,
          createdDate,
          description,
          gross: serializeMoney({ currency, minorUnits: grossMinor }),
          fee: serializeMoney({ currency, minorUnits: feeMinor }),
          net: serializeMoney({ currency, minorUnits: netMinor }),
        });
      }

      if (unsupportedReason) {
        skippedWarnings.push(
          `Skipped Stripe payout ${payoutId} (${payoutDate}) containing ${unsupportedReason}; reconcile manually.`,
        );
        continue;
      }

      if (!items.length) {
        skippedWarnings.push(
          `Stripe payout ${payoutId} (${payoutDate}) has no itemised balance transactions available yet and will be retried.`,
        );
        markUnresolved(payoutDate);
        continue;
      }

      if (netMinorUnits !== expectedPayoutMinorUnits) {
        throw new BankSyncError(
          "conflict",
          `Stripe payout ${payoutId} net total does not reconcile with its itemised balance transactions.`,
        );
      }
      if (netMinorUnits <= 0n || feesMinorUnits < 0n) {
        skippedWarnings.push(
          `Skipped Stripe payout ${payoutId} (${payoutDate}) because non-positive payouts and negative net fees require manual reconciliation.`,
        );
        continue;
      }

      items.sort((a, b) => a.balanceTransactionId.localeCompare(b.balanceTransactionId));
      batches.push({
        payoutId,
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

    const accounts =
      balance || discoveredPayoutCurrencies.size > 0
        ? accountsFromBalance(
            balance,
            discoveredPayoutCurrencies,
            defaultCurrency,
            balanceObservedAt,
          )
        : undefined;

    return {
      batches: batches.sort(
        (a, b) => a.payoutDate.localeCompare(b.payoutDate) || a.payoutId.localeCompare(b.payoutId),
      ),
      ...(accounts ? { accounts } : {}),
      ...(skippedWarnings.length ? { skippedWarnings } : {}),
      ...(unresolvedFromDate ? { unresolvedFromDate } : {}),
      ...(budgetExhausted ? { budgetExhausted: true } : {}),
    };
  },
};
