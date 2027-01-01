import "server-only";

import type { Currency, Money } from "@ambial/core/money";
import type {
  BankConnectorDescriptor,
  OAuthInstitutionView,
  OAuthPsuType,
} from "../../lib/bank-sync";
import type { StatementProvider } from "../../lib/statement-import";
import type { ParsedStripePayoutBatch } from "../imports/stripe/read-payouts";

export type BankSyncErrorCode = "not-found" | "validation" | "conflict" | "auth" | "rate-limit";

export type OAuthCallbackErrorReason =
  | "cancelled"
  | "provider_error"
  | "invalid_callback"
  | "account_mismatch"
  | "auth_failed"
  | "insufficient_permission"
  | "unsupported_accounts"
  | "config_error"
  | "unexpected";

export class BankSyncError extends Error {
  constructor(
    public readonly code: BankSyncErrorCode,
    message: string,
    public readonly companyId?: string,
    public readonly reason?: OAuthCallbackErrorReason,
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
  /** True when resuming a budget-capped paginated backfill from `fromDate`. */
  resumingBackfill?: boolean;
};

export type BalanceSnapshot = {
  minorUnits: bigint;
  /** Effective accounting date (YYYY-MM-DD). */
  effectiveDate: string;
  /** Actual UTC retrieval timestamp (ISO-8601). */
  observedAtIso: string;
};

export type DiscoveredAccount = {
  externalAccountId: string;
  externalSubId?: string | null;
  accountName: string;
  currency: Currency;
  latestBalanceMinorUnits?: bigint | null;
  /** Effective accounting date (YYYY-MM-DD) of the balance snapshot when distinct from retrieval time. */
  latestBalanceDate?: string | null;
  /** Actual UTC retrieval timestamp when the balance was observed from the provider API. */
  latestBalanceAt?: string | null;
  /** All valid booked balance snapshots returned by the provider (e.g. yesterday CLBD alongside today ITBD). */
  balanceObservations?: BalanceSnapshot[];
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
  /** Effective accounting date (YYYY-MM-DD) of the balance snapshot when distinct from retrieval time. */
  latestBalanceDate?: string | null;
  /** Actual UTC retrieval timestamp when the balance was observed from the provider API. */
  latestBalanceAt?: string | null;
  /** All valid booked balance snapshots returned by the provider (e.g. yesterday CLBD alongside today ITBD). */
  balanceObservations?: BalanceSnapshot[];
  /** Non-fatal warnings for malformed settled items that could not be safely imported. */
  warnings?: string[];
  /** Earliest date that had an unresolved/malformed item so cursors do not advance past it. */
  unresolvedFromDate?: string | null;
  /** Next date to resume from on a follow-up sync when pagination hit the per-run request budget. */
  nextResumeDate?: string | null;
  /** Inclusive calendar range whose transaction pages were fetched completely in this sync pass. */
  coveredFromDate?: string | null;
  coveredToDate?: string | null;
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
  currency: Currency;
};

export type TokenValidationResult = {
  displayName: string;
  /** Stable provider customer/account identifier used to prevent account switching on credential rotation. */
  principalId?: string | null;
  accounts: DiscoveredAccount[];
  metadata?: Record<string, unknown>;
};

export type OAuthInstitution = OAuthInstitutionView;

export type OAuthStartInput = {
  institutionId: string;
  countryCode: string;
  psuType: OAuthPsuType;
  redirectUrl: string;
  state: string;
  maximumConsentValiditySeconds?: number;
};

export type OAuthStartResult = {
  authUrl: string;
  state: string;
};

export type OAuthCompleteInput = {
  code: string;
  state?: string;
  redirectUrl?: string;
  codeVerifier?: string;
  expectedInstitutionId?: string;
  expectedCountryCode?: string;
  expectedPsuType?: OAuthPsuType;
};

export type OAuthCompleteResult = TokenValidationResult & {
  credentials: Record<string, unknown>;
  consentExpiresAt: string | null;
};

export type BaseBankConnector = {
  readonly descriptor: BankConnectorDescriptor;
  /** Optional runtime check for connectors requiring server-side app credentials (e.g. Enable Banking). */
  isConfigured?: () => boolean;
  /**
   * True when the provider may replace a settled transaction's reference during overlap windows
   * so ingestion should reconcile disappeared references across fully covered calendar ranges.
   */
  readonly reconcilesReplacedReferences?: boolean;
};

export type TokenBankTransactionConnector = BaseBankConnector & {
  readonly authKind: "token";
  readonly dataKind: "bank-transactions";
  readonly statementProvider: StatementProvider;
  validateAndDiscover(
    credentials: { token: string },
    fetcher?: typeof fetch,
    defaultCurrency?: Currency,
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
    defaultCurrency?: Currency,
    now?: () => Date,
  ): Promise<TokenValidationResult>;
  syncPayoutBatches(
    credentials: { token: string },
    window: SyncDateWindow,
    fetcher?: typeof fetch,
    defaultCurrency?: Currency,
    options?: { skipExistingPayoutIds?: ReadonlySet<string>; now?: () => Date },
  ): Promise<SyncedPayoutBatchesResult>;
};

export type OAuthBankTransactionConnector = BaseBankConnector & {
  readonly authKind: "oauth";
  readonly dataKind: "bank-transactions";
  readonly statementProvider: StatementProvider;
  listInstitutions(
    countryCode: string,
    fetcher?: typeof fetch,
    now?: () => Date,
  ): Promise<OAuthInstitution[]>;
  startAuthorization(
    input: OAuthStartInput,
    fetcher?: typeof fetch,
    now?: () => Date,
  ): Promise<OAuthStartResult>;
  completeAuthorization(
    input: OAuthCompleteInput,
    fetcher?: typeof fetch,
    now?: () => Date,
  ): Promise<OAuthCompleteResult>;
  refreshCredentials?(
    credentials: Record<string, unknown>,
    fetcher?: typeof fetch,
    now?: () => Date,
  ): Promise<{ credentials: Record<string, unknown>; consentExpiresAt?: string | null }>;
  revokeSession?(
    credentials: Record<string, unknown>,
    fetcher?: typeof fetch,
    now?: () => Date,
  ): Promise<void>;
  syncAccount(
    credentials: Record<string, unknown>,
    account: AccountSyncTarget,
    window: SyncDateWindow,
    fetcher?: typeof fetch,
    now?: () => Date,
  ): Promise<SyncedAccountResult>;
};

export type BankConnector =
  | TokenBankTransactionConnector
  | TokenPayoutBatchConnector
  | OAuthBankTransactionConnector;

export type BankConnectorRegistryMap = Partial<Record<string, BankConnector>>;
