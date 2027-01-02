import type { Currency, SerializedMoney } from "@ambial/core/money";
import type { MatchedStripePayout } from "./stripe-payouts";
import type { BankReversalEntry, BankTreatment, BankTreatmentKind } from "./treatments";

export const MAX_STATEMENT_BYTES = 750 * 1024;

export const statementProviders = ["revolut", "csv", "starling", "enable-banking"] as const;
export type BuiltInStatementProvider = (typeof statementProviders)[number];
export type StatementProvider = BuiltInStatementProvider | (string & {});

/** Default connected API bank providers that sync settled bank movements directly. */
export const syncedBankProviders = [
  "starling",
  "enable-banking",
] as const satisfies readonly StatementProvider[];

/** Standard bank providers emit canonical DEBIT/CREDIT rows (as opposed to Revolut-specific types). */
export function isStandardBankProvider(
  provider: string,
  syncedProviders: readonly string[] = syncedBankProviders,
): boolean {
  return provider === "csv" || syncedProviders.includes(provider);
}

/** Connected API bank feeds that sync settled movements directly from provider APIs. */
export function isSyncedBankProvider(
  provider: string,
  syncedProviders: readonly string[] = syncedBankProviders,
): boolean {
  return syncedProviders.includes(provider);
}

/** Shared canonical wallet filter key used across Bank accounts and Transactions. */
export function encodeWalletKey(wallet: {
  walletId?: string;
  provider?: StatementProvider | string;
  account: string;
  currency: Currency | string;
}): string {
  if (wallet.walletId) return wallet.walletId;
  return JSON.stringify([wallet.provider ?? "revolut", wallet.account, wallet.currency]);
}

function parseLegacyWalletKey(
  walletParam: string,
):
  | { kind: "source3"; provider: string; account: string; currency: string }
  | { kind: "account2"; account: string; currency: string }
  | null {
  try {
    const parsed = JSON.parse(walletParam);
    if (Array.isArray(parsed) && parsed.length === 3) {
      const [provider, account, currency] = parsed;
      if (
        typeof provider === "string" &&
        typeof account === "string" &&
        typeof currency === "string"
      ) {
        return { kind: "source3", provider, account, currency };
      }
    }
    if (Array.isArray(parsed) && parsed.length === 2) {
      const [account, currency] = parsed;
      if (typeof account === "string" && typeof currency === "string") {
        return { kind: "account2", account, currency };
      }
    }
  } catch {
    // Non-JSON durable wallet ID
  }
  return null;
}

/** Matches durable `walletId`, canonical 3-part `[provider, account, currency]` source tuples, or legacy 2-part `[account, currency]` filter. */
export function matchesWalletFilter(
  walletParam: string,
  row: {
    walletId?: string;
    provider?: StatementProvider | string;
    account: string;
    currency: Currency | string;
    sources?: ReadonlyArray<{ provider: StatementProvider | string; account: string }>;
  },
): boolean {
  if (!walletParam) return true;
  if (row.walletId && walletParam === row.walletId) return true;
  const legacy = parseLegacyWalletKey(walletParam);
  if (!legacy) return false;
  if (legacy.currency !== row.currency) return false;
  if (legacy.kind === "source3") {
    // When explicit source tuples are available, 3-part legacy keys match ONLY actual sources
    // and never a renamed display name.
    if (row.sources && row.sources.length > 0) {
      return row.sources.some(
        (source) => source.provider === legacy.provider && source.account === legacy.account,
      );
    }
    return (row.provider ?? "revolut") === legacy.provider && row.account === legacy.account;
  }
  if (row.sources && row.sources.length > 0) {
    return (
      row.sources.some((source) => source.account === legacy.account) ||
      row.account === legacy.account
    );
  }
  return row.account === legacy.account;
}

/**
 * Resolves a wallet filter parameter against a list of wallets with strict precedence:
 * 1. Exact durable key (`walletId` or encoded key)
 * 2. Exact 3-part `[provider, account, currency]` source tuple (never display name)
 * 3. Legacy 2-part `[account, currency]` matching an actual source account
 * 4. Legacy 2-part `[account, currency]` matching display name
 */
export function findMatchingWallets<
  T extends {
    walletId?: string;
    provider?: StatementProvider | string;
    account: string;
    currency: Currency | string;
    sources?: ReadonlyArray<{ provider: StatementProvider | string; account: string }>;
  },
>(walletParam: string, wallets: readonly T[]): T[] {
  if (!walletParam) return [...wallets];
  const exact = wallets.filter(
    (wallet) =>
      (wallet.walletId && wallet.walletId === walletParam) ||
      (!wallet.walletId && !wallet.sources?.length && encodeWalletKey(wallet) === walletParam),
  );
  if (exact.length > 0) return exact;
  const legacy = parseLegacyWalletKey(walletParam);
  if (!legacy) return [];
  if (legacy.kind === "source3") {
    return wallets.filter((wallet) => {
      if (wallet.currency !== legacy.currency) return false;
      if (wallet.sources && wallet.sources.length > 0) {
        return wallet.sources.some(
          (source) => source.provider === legacy.provider && source.account === legacy.account,
        );
      }
      return (
        (wallet.provider ?? "revolut") === legacy.provider && wallet.account === legacy.account
      );
    });
  }
  const source2Matches = wallets.filter(
    (wallet) =>
      wallet.currency === legacy.currency &&
      Boolean(wallet.sources?.some((source) => source.account === legacy.account)),
  );
  if (source2Matches.length > 0) return source2Matches;
  return wallets.filter(
    (wallet) => wallet.currency === legacy.currency && wallet.account === legacy.account,
  );
}

export type CsvAmountMode = "signed" | "split";
export type CsvDateFormat = "auto" | "iso" | "uk" | "us" | "eu-dot";
export type CsvDetectedDelimiter = "," | ";" | "\t";
export type CsvDelimiter = "auto" | CsvDetectedDelimiter;
export type CsvNumberFormat = "auto" | "dot" | "comma";

export type CsvColumnMapping = {
  accountName: string;
  currency: Currency | "";
  currencyColumn?: string;
  delimiter?: CsvDelimiter;
  numberFormat?: CsvNumberFormat;
  dateColumn: string;
  dateFormat: CsvDateFormat;
  descriptionColumn: string;
  referenceColumn?: string;
  amountMode: CsvAmountMode;
  amountColumn?: string;
  debitColumn?: string;
  creditColumn?: string;
  balanceColumn?: string;
};

export type CsvColumnCurrencyEvidence = {
  currency?: Currency;
  /** Currencies compatible with the column's observed symbols/codes (e.g. "$" -> USD/CAD/...). */
  compatibleCurrencies?: Currency[];
  ambiguous?: boolean;
};

export type CsvHeaderInspection = {
  isRevolut: boolean;
  headers: string[];
  sampleRows: string[][];
  detectedDelimiter: CsvDetectedDelimiter;
  suggested: Partial<CsvColumnMapping>;
  /** True when the file contains ambiguous or conflicting currency cues requiring explicit selection. */
  currencyAmbiguous?: boolean;
  /** Per-column currency evidence across all rows so remapping monetary columns re-evaluates currency cleanly. */
  columnCurrencyEvidence?: Record<string, CsvColumnCurrencyEvidence>;
  /** Unambiguous single currency observed in a dedicated currency column (preserved across monetary remaps). */
  detectedCurrencyColumnValue?: Currency;
};

export type SerializedStatementRow = {
  rowNumber: number;
  account: string;
  transactionId: string;
  type: string;
  completedDate: string;
  description: string;
  reference: string;
  amount: SerializedMoney;
  paymentAmount: SerializedMoney;
  originalAmount: SerializedMoney;
  fee: SerializedMoney;
  balance: SerializedMoney;
  balanceMissing?: boolean;
  exchangeRate: string | null;
};

export type PreviewStatementRow = SerializedStatementRow & { status: "new" | "duplicate" };
export type StatementPreview = {
  fileHash: string;
  rows: PreviewStatementRow[];
  newCount: number;
  duplicateCount: number;
};
export type ImportResult = {
  importedCount: number;
  duplicateCount: number;
  autoApprovedCount?: number;
};
export type ExchangeCounterpart = {
  id: string;
  account: string;
  amount: SerializedMoney;
};
export type ExpenseCategoryChange = {
  revision: number;
  fromCategoryName: string;
  toCategoryName: string;
  changedAt: string;
  changedByName: string;
};
export type ImportedStatementRow = SerializedStatementRow & {
  id: string;
  walletId?: string;
  walletName?: string;
  provider: StatementProvider;
  importedAt: string;
  evidenceHash: string;
  expenseCategory: string | null;
  expenseCategoryName: string | null;
  expenseDescription: string | null;
  expenseApprovalGeneration?: number;
  expenseCategoryRevision?: number;
  expenseCategoryHistory?: ExpenseCategoryChange[];
  expenseAmount: SerializedMoney | null;
  bankRuleId?: string | null;
  bankRuleName?: string | null;
  autoApproved?: boolean;
  reviewable: boolean;
  directorLoan?: boolean;
  directorLoanId?: string | null;
  directorLoanRepayment?: boolean;
  directorLoanRepaymentId?: string | null;
  repaymentEligible?: boolean;
  paymentEligible?: boolean;
  matchedInvoice?: { id: string; number: string; matchId?: string } | null;
  matchedStripePayout?: MatchedStripePayout | null;
  treatment?: BankTreatment | null;
  eligibleTreatments?: BankTreatmentKind[];
  reversalHistory?: BankReversalEntry[];
  exchange?:
    | { status: "paired"; counterpart: ExchangeCounterpart }
    | { status: "pending"; counterpart: null };
};
export type ImportedWallet = {
  walletId?: string;
  provider?: StatementProvider;
  account: string;
  currency: Currency;
  rowCount: number;
  earliestDate: string | null;
  latestDate: string | null;
  latestBalance: SerializedMoney | null;
  latestBalanceSource?: "statement" | "api" | null;
  latestBalanceObservedAt?: string | null;
  sources?: Array<{ provider: StatementProvider; account: string }>;
};
export type RecentStatementImport = { importedAt: string; rowCount: number };
