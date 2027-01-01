import type { Currency, SerializedMoney } from "@ambial/core/money";

export const bankConnectorIds = ["starling", "stripe", "enable-banking"] as const;
export type BuiltInBankConnectorId = (typeof bankConnectorIds)[number];
export type BankConnectorId = BuiltInBankConnectorId | (string & {});

const CONNECTOR_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function isValidConnectorSlug(value: unknown): value is BankConnectorId {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    CONNECTOR_SLUG.test(value)
  );
}

export type BankConnectorAuthKind = "token" | "oauth";
export type BankConnectorDataKind = "bank-transactions" | "payout-batches";
export type BankConnectionStatus = "active" | "needs-reauth" | "error" | "disconnected";
export type BankSyncTriggerKind = "manual" | "scheduled" | "initial";
export type BankSyncRunStatus = "succeeded" | "partial" | "failed";
export type OAuthPsuType = "business" | "personal";

export const oauthCountries = [
  { code: "GB", label: "United Kingdom" },
  { code: "NL", label: "Netherlands" },
  { code: "DE", label: "Germany" },
  { code: "FR", label: "France" },
  { code: "IE", label: "Ireland" },
  { code: "BE", label: "Belgium" },
  { code: "ES", label: "Spain" },
  { code: "IT", label: "Italy" },
  { code: "AT", label: "Austria" },
  { code: "FI", label: "Finland" },
  { code: "SE", label: "Sweden" },
  { code: "DK", label: "Denmark" },
  { code: "NO", label: "Norway" },
  { code: "PT", label: "Portugal" },
  { code: "PL", label: "Poland" },
  { code: "LU", label: "Luxembourg" },
  { code: "EE", label: "Estonia" },
  { code: "LV", label: "Latvia" },
  { code: "LT", label: "Lithuania" },
  { code: "CZ", label: "Czechia" },
  { code: "SK", label: "Slovakia" },
  { code: "SI", label: "Slovenia" },
  { code: "HU", label: "Hungary" },
  { code: "RO", label: "Romania" },
  { code: "BG", label: "Bulgaria" },
  { code: "HR", label: "Croatia" },
  { code: "GR", label: "Greece" },
  { code: "CY", label: "Cyprus" },
  { code: "MT", label: "Malta" },
  { code: "IS", label: "Iceland" },
  { code: "LI", label: "Liechtenstein" },
] as const;

export function isBankConnectorId(value: unknown): value is BuiltInBankConnectorId {
  return typeof value === "string" && (bankConnectorIds as readonly string[]).includes(value);
}

export function isOAuthPsuType(value: unknown): value is OAuthPsuType {
  return value === "business" || value === "personal";
}

export function isOAuthCountryCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{2}$/.test(value);
}

export type OAuthInstitutionView = {
  id: string;
  name: string;
  countryCode: string;
  logoUrl?: string;
  psuTypes: OAuthPsuType[];
  maximumConsentValiditySeconds?: number;
  beta?: boolean;
};

export type StartOAuthFeedInput = {
  connectorId: BankConnectorId;
  institutionId: string;
  countryCode: string;
  psuType?: OAuthPsuType;
  displayName?: string;
  initialSyncDays?: number;
  maximumConsentValiditySeconds?: number;
};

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
  currency: Currency;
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
