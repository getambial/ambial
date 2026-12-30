import type { SerializedMoney } from "@ambial/core/money";
import type { AppCurrency } from "./currencies";

export const bankConnectorIds = ["starling", "stripe", "enable-banking"] as const;
export type BankConnectorId = (typeof bankConnectorIds)[number];

export type BankConnectorAuthKind = "token" | "oauth";
export type BankConnectorDataKind = "bank-transactions" | "payout-batches";
export type BankConnectionStatus = "active" | "needs-reauth" | "error" | "disconnected";
export type BankSyncTriggerKind = "manual" | "scheduled" | "initial";
export type BankSyncRunStatus = "succeeded" | "partial" | "failed";

export function isBankConnectorId(value: unknown): value is BankConnectorId {
  return typeof value === "string" && (bankConnectorIds as readonly string[]).includes(value);
}

export type BankConnectorDescriptor = {
  id: BankConnectorId;
  name: string;
  authKind: BankConnectorAuthKind;
  dataKind: BankConnectorDataKind;
  available: boolean;
  tokenPlaceholder?: string;
  setupHint: string;
  docsUrl: string;
};

export type BankConnectionAccountView = {
  id: string;
  externalAccountId: string;
  accountName: string;
  currency: AppCurrency;
  syncEnabled: boolean;
  cursorDate: string | null;
  latestBalance: SerializedMoney | null;
  latestBalanceAt: string | null;
};

export type BankSyncRunView = {
  id: string;
  triggerKind: BankSyncTriggerKind;
  status: BankSyncRunStatus;
  importedCount: number;
  duplicateCount: number;
  skippedLockedCount: number;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string;
};

export type BankConnectionView = {
  id: string;
  connectorId: BankConnectorId;
  displayName: string;
  authKind: BankConnectorAuthKind;
  status: BankConnectionStatus;
  consentExpiresAt: string | null;
  syncIntervalMinutes: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  nextSyncAt: string | null;
  createdAt: string;
  accounts: BankConnectionAccountView[];
  recentRuns: BankSyncRunView[];
};

export type ConnectTokenFeedInput = {
  connectorId: BankConnectorId;
  token: string;
  displayName?: string;
  initialSyncDays?: number;
};

export type BankSyncResultView = {
  runId: string;
  status: BankSyncRunStatus;
  importedCount: number;
  duplicateCount: number;
  skippedLockedCount: number;
  errorMessage: string | null;
};
