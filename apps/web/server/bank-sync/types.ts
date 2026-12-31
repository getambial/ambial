import "server-only";

import type { Money } from "@ambial/core/money";
import type { BankConnectorDescriptor, BankConnectorId } from "../../lib/bank-sync";
import type { AppCurrency } from "../../lib/currencies";
import type { StatementProvider } from "../../lib/statement-import";
import type { ParsedStripePayoutBatch } from "../imports/stripe/read-payouts";

export type BankSyncErrorCode = "not-found" | "validation" | "conflict" | "auth";

export class BankSyncError extends Error {
  constructor(
    public readonly code: BankSyncErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export type SyncDateWindow = {
  /** Inclusive ISO date (YYYY-MM-DD). */
  fromDate: string;
  /** Inclusive ISO date (YYYY-MM-DD). */
  toDate: string;
};

export type DiscoveredAccount = {
  externalAccountId: string;
  externalSubId?: string | null;
  accountName: string;
  currency: AppCurrency;
  latestBalanceMinorUnits?: bigint | null;
  latestBalanceAt?: string | null;
};

export type NormalizedBankTransaction = {
  externalId: string;
  /** Settled/booked UTC calendar date (YYYY-MM-DD). Pending rows must be filtered out by the adapter. */
  completedDate: string;
  /** Authoritative provider settlement/booking ISO-8601 timestamp when available, used for same-day ordering. */
  bookedAt?: string | null;
  /** Signed movement in exact bigint minor units (negative for outflows, positive for inflows). */
  amount: Money;
  description: string;
  reference: string;
  /** Optional exact running balance after this movement (omit when the provider API does not supply it). */
  balanceAfter?: Money | null;
};

export type SyncedAccountResult = {
  transactions: NormalizedBankTransaction[];
  latestBalanceMinorUnits?: bigint | null;
  latestBalanceAt?: string | null;
  /** Non-fatal warnings for malformed settled items that could not be safely imported. */
  warnings?: string[];
  /** Earliest date that had an unresolved/malformed item so cursors do not advance past it. */
  unresolvedFromDate?: string | null;
};

export type SyncedPayoutBatchesResult = {
  batches: ParsedStripePayoutBatch[];
  accounts?: DiscoveredAccount[];
  skippedWarnings?: string[];
  /** Earliest payout date that had an incomplete/retryable automatic payout. */
  unresolvedFromDate?: string | null;
  /** True when the per-run HTTP budget was reached so the next sync skips already-imported payouts to resume cleanly. */
  budgetExhausted?: boolean;
};

export type AccountSyncTarget = {
  externalAccountId: string;
  externalSubId: string | null;
  accountName: string;
  currency: AppCurrency;
};

export type TokenValidationResult = {
  displayName: string;
  /** Stable provider customer/account identifier used to prevent account switching on credential rotation. */
  principalId?: string | null;
  accounts: DiscoveredAccount[];
  metadata?: Record<string, unknown>;
};

export type OAuthInstitution = {
  id: string;
  name: string;
  countryCode: string;
  logoUrl?: string;
};

export type OAuthStartResult = {
  authUrl: string;
  state: string;
};

export type OAuthCompleteResult = TokenValidationResult & {
  credentials: Record<string, unknown>;
  consentExpiresAt: string | null;
};

export type BaseBankConnector = {
  readonly descriptor: BankConnectorDescriptor;
};

export type TokenBankTransactionConnector = BaseBankConnector & {
  readonly authKind: "token";
  readonly dataKind: "bank-transactions";
  readonly statementProvider: StatementProvider;
  validateAndDiscover(
    credentials: { token: string },
    fetcher?: typeof fetch,
    defaultCurrency?: AppCurrency,
    now?: () => Date,
  ): Promise<TokenValidationResult>;
  syncAccount(
    credentials: { token: string },
    account: AccountSyncTarget,
    window: SyncDateWindow,
    fetcher?: typeof fetch,
    now?: () => Date,
  ): Promise<SyncedAccountResult>;
};

export type TokenPayoutBatchConnector = BaseBankConnector & {
  readonly authKind: "token";
  readonly dataKind: "payout-batches";
  validateAndDiscover(
    credentials: { token: string },
    fetcher?: typeof fetch,
    defaultCurrency?: AppCurrency,
    now?: () => Date,
  ): Promise<TokenValidationResult>;
  syncPayoutBatches(
    credentials: { token: string },
    window: SyncDateWindow,
    fetcher?: typeof fetch,
    defaultCurrency?: AppCurrency,
    options?: { skipExistingPayoutIds?: ReadonlySet<string>; now?: () => Date },
  ): Promise<SyncedPayoutBatchesResult>;
};

export type OAuthBankTransactionConnector = BaseBankConnector & {
  readonly authKind: "oauth";
  readonly dataKind: "bank-transactions";
  readonly statementProvider: StatementProvider;
  listInstitutions(countryCode: string, fetcher?: typeof fetch): Promise<OAuthInstitution[]>;
  startAuthorization(
    input: { institutionId: string; countryCode: string; redirectUrl: string; state: string },
    fetcher?: typeof fetch,
  ): Promise<OAuthStartResult>;
  completeAuthorization(
    input: { code: string; state?: string; redirectUrl?: string; codeVerifier?: string },
    fetcher?: typeof fetch,
  ): Promise<OAuthCompleteResult>;
  refreshCredentials?(
    credentials: Record<string, unknown>,
    fetcher?: typeof fetch,
  ): Promise<{ credentials: Record<string, unknown>; consentExpiresAt?: string | null }>;
  syncAccount(
    credentials: Record<string, unknown>,
    account: AccountSyncTarget,
    window: SyncDateWindow,
    fetcher?: typeof fetch,
  ): Promise<SyncedAccountResult>;
};

export type BankConnector =
  | TokenBankTransactionConnector
  | TokenPayoutBatchConnector
  | OAuthBankTransactionConnector;

export type BankConnectorRegistryMap = Partial<Record<BankConnectorId, BankConnector>>;
