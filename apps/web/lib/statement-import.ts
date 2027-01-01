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

/** Matches durable `walletId`, canonical 3-part `[provider, account, currency]`, or legacy 2-part `[account, currency]` filter. */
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
  if (
    walletParam === JSON.stringify([row.provider ?? "revolut", row.account, row.currency]) ||
    walletParam === JSON.stringify([row.account, row.currency])
  ) {
    return true;
  }
  return Boolean(
    row.sources?.some(
      (source) =>
        walletParam === JSON.stringify([source.provider, source.account, row.currency]) ||
        walletParam === JSON.stringify([source.account, row.currency]),
    ),
  );
}

export type CsvAmountMode = "signed" | "split";
export type CsvDateFormat = "auto" | "iso" | "uk" | "us" | "eu-dot";
export type CsvDetectedDelimiter = "," | ";" | "\t";
export type CsvDelimiter = "auto" | CsvDetectedDelimiter;
export type CsvNumberFormat = "auto" | "dot" | "comma";

export type CsvColumnMapping = {
  accountName: string;
  currency: Currency;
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

export type CsvHeaderInspection = {
  isRevolut: boolean;
  headers: string[];
  sampleRows: string[][];
  detectedDelimiter: CsvDetectedDelimiter;
  suggested: Partial<CsvColumnMapping>;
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
