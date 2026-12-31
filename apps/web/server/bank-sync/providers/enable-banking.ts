import "server-only";

import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { currencyDecimals, type Money, parseMoney } from "@ambial/core/money";
import { isOAuthCountryCode, isOAuthPsuType, type OAuthPsuType } from "../../../lib/bank-sync";
import {
  type VerifiedConnectorCurrency,
  isVerifiedConnectorCurrency,
} from "../../../lib/currencies";
import {
  type AccountSyncTarget,
  type BalanceSnapshot,
  BankSyncError,
  type DiscoveredAccount,
  type NormalizedBankTransaction,
  type OAuthBankTransactionConnector,
  type OAuthCompleteInput,
  type OAuthCompleteResult,
  type OAuthInstitution,
  type OAuthStartInput,
  type OAuthStartResult,
  type SyncDateWindow,
  type SyncedAccountResult,
} from "../types";

const DEFAULT_ENABLE_BANKING_API_URL = "https://api.enablebanking.com";
const REQUEST_TIMEOUT_MS = 15_000;
const JWT_TTL_SECONDS = 300;
const DEFAULT_CONSENT_VALIDITY_SECONDS = 90 * 24 * 60 * 60;
const CONSENT_SAFETY_MARGIN_SECONDS = 300;
const DEFAULT_MAX_PAGES_PER_SYNC = 50;

const KNOWN_NON_SETTLED_STATUSES = new Set(["PDNG", "INFO", "FUTR", "CNCL", "HOLD"]);
const AUTH_ERROR_CODES = new Set([
  "EXPIRED_SESSION",
  "SESSION_EXPIRED",
  "INVALID_SESSION",
  "CONSENT_EXPIRED",
  "ACCESS_EXPIRED",
  "UNAUTHORIZED",
  "UNAUTHORIZED_ACCESS",
  "PSU_NOT_AUTHENTICATED",
]);
// Only booked accounting balance types may be used to value booked cash; never substitute available/expected cash.
const BOOKED_BALANCE_TYPES = ["CLBD", "ITBD"] as const;
type BookedBalanceType = (typeof BOOKED_BALANCE_TYPES)[number];

const TRUSTED_AUTH_HOST_SUFFIXES = ["enablebanking.com", "tilisy.com"] as const;

export type EnableBankingConfig = {
  appId: string;
  privateKeyPem: string;
  apiUrl?: string;
  /** Optional page cap override for tests (defaults to 50 pages per sync run). */
  maxPagesPerSync?: number;
};

type EnableBankingErrorBody = {
  code?: unknown;
  error?: unknown;
};

type EnableBankingAspsp = {
  name?: unknown;
  country?: unknown;
  logo?: unknown;
  psu_types?: unknown;
  maximum_consent_validity?: unknown;
  beta?: unknown;
};

type EnableBankingAmount = {
  amount?: unknown;
  currency?: unknown;
};

type EnableBankingAccountId = {
  iban?: unknown;
  bban?: unknown;
  other?: {
    identification?: unknown;
    scheme_name?: unknown;
  };
};

type EnableBankingSessionAccount = {
  uid?: unknown;
  identification_hash?: unknown;
  account_id?: EnableBankingAccountId;
  all_account_ids?: { identification?: unknown; scheme_name?: unknown }[];
  currency?: unknown;
  name?: unknown;
  details?: unknown;
  product?: unknown;
};

type EnableBankingSessionResponse = {
  session_id?: unknown;
  accounts?: EnableBankingSessionAccount[];
  aspsp?: {
    name?: unknown;
    country?: unknown;
  };
  psu_type?: unknown;
  access?: {
    valid_until?: unknown;
  };
};

type EnableBankingBalance = {
  balance_amount?: EnableBankingAmount;
  balance_type?: unknown;
  reference_date?: unknown;
  last_change_date_time?: unknown;
};

type EnableBankingTransaction = {
  entry_reference?: unknown;
  transaction_amount?: EnableBankingAmount;
  credit_debit_indicator?: unknown;
  status?: unknown;
  booking_date?: unknown;
  value_date?: unknown;
  transaction_date?: unknown;
  remittance_information?: unknown;
  creditor?: { name?: unknown } | null;
  debtor?: { name?: unknown } | null;
  reference_number?: unknown;
  note?: unknown;
};

function resolveApiUrl(override?: string): string {
  const configured = (override ?? process.env.AMBIAL_ENABLE_BANKING_API_URL)?.trim();
  if (!configured) return DEFAULT_ENABLE_BANKING_API_URL;
  const normalized = configured.replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production" && !normalized.startsWith("https://")) {
    throw new BankSyncError(
      "validation",
      "AMBIAL_ENABLE_BANKING_API_URL must use HTTPS in production.",
      undefined,
      "config_error",
    );
  }
  return normalized;
}

function normalizePem(raw: string): string {
  return raw.replace(/\\n/g, "\n").trim();
}

function loadPrivateKeyPem(override?: string): string {
  if (override !== undefined) return normalizePem(override);
  const inline = process.env.AMBIAL_ENABLE_BANKING_PRIVATE_KEY?.trim();
  if (inline) return normalizePem(inline);
  const keyPath = process.env.AMBIAL_ENABLE_BANKING_PRIVATE_KEY_PATH?.trim();
  if (keyPath) {
    if (!existsSync(keyPath)) {
      throw new BankSyncError(
        "validation",
        "AMBIAL_ENABLE_BANKING_PRIVATE_KEY_PATH points to a file that does not exist.",
        undefined,
        "config_error",
      );
    }
    return normalizePem(readFileSync(keyPath, "utf8"));
  }
  return "";
}

export function isEnableBankingConfigured(config?: EnableBankingConfig): boolean {
  const appId = (config?.appId ?? process.env.AMBIAL_ENABLE_BANKING_APP_ID)?.trim() ?? "";
  if (!appId) return false;
  if (config?.privateKeyPem !== undefined) return Boolean(config.privateKeyPem.trim());
  if (process.env.AMBIAL_ENABLE_BANKING_PRIVATE_KEY?.trim()) return true;
  const keyPath = process.env.AMBIAL_ENABLE_BANKING_PRIVATE_KEY_PATH?.trim();
  return Boolean(keyPath && existsSync(keyPath));
}

function resolveRuntimeConfig(override?: EnableBankingConfig): {
  appId: string;
  key: KeyObject;
  apiUrl: string;
  maxPagesPerSync: number;
} {
  const appId = (override?.appId ?? process.env.AMBIAL_ENABLE_BANKING_APP_ID)?.trim() ?? "";
  const pem = loadPrivateKeyPem(override?.privateKeyPem);
  if (!appId || !pem) {
    throw new BankSyncError(
      "validation",
      "Enable Banking is not configured. Set AMBIAL_ENABLE_BANKING_APP_ID and AMBIAL_ENABLE_BANKING_PRIVATE_KEY (or AMBIAL_ENABLE_BANKING_PRIVATE_KEY_PATH).",
      undefined,
      "config_error",
    );
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new BankSyncError(
      "validation",
      "Enable Banking private key is not a valid PEM RSA private key.",
      undefined,
      "config_error",
    );
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new BankSyncError(
      "validation",
      "Enable Banking private key must be an RSA key for RS256 signing.",
      undefined,
      "config_error",
    );
  }
  const maxPagesPerSync =
    typeof override?.maxPagesPerSync === "number" &&
    Number.isInteger(override.maxPagesPerSync) &&
    override.maxPagesPerSync >= 1
      ? override.maxPagesPerSync
      : DEFAULT_MAX_PAGES_PER_SYNC;
  return { appId, key, apiUrl: resolveApiUrl(override?.apiUrl), maxPagesPerSync };
}

function base64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** Signs a short-lived RS256 JWT for authenticating requests to api.enablebanking.com. */
export function createEnableBankingJwt(
  config?: EnableBankingConfig,
  now: () => Date = () => new Date(),
): string {
  const { appId, key } = resolveRuntimeConfig(config);
  const iat = Math.floor(now().getTime() / 1000);
  const header = base64UrlJson({ alg: "RS256", typ: "JWT", kid: appId });
  const payload = base64UrlJson({
    iss: "enablebanking.com",
    aud: "api.enablebanking.com",
    iat,
    exp: iat + JWT_TTL_SECONDS,
  });
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(key).toString("base64url");
  return `${signingInput}.${signature}`;
}

async function parseErrorBody(response: Response): Promise<EnableBankingErrorBody | null> {
  try {
    const parsed = (await response.json()) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as EnableBankingErrorBody;
    }
    return null;
  } catch {
    return null;
  }
}

function extractErrorCode(body: EnableBankingErrorBody | null): string {
  if (!body) return "";
  if (typeof body.error === "string" && body.error.trim()) return body.error.trim().toUpperCase();
  if (typeof body.code === "string" && body.code.trim()) return body.code.trim().toUpperCase();
  return "";
}

class EnableBankingHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly errorCode: string,
  ) {
    super(`Enable Banking request failed with HTTP ${status}.`);
  }
}

async function enableBankingRequest<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: {
    body?: Record<string, unknown>;
    fetcher: typeof fetch;
    config?: EnableBankingConfig;
    now: () => Date;
  },
): Promise<T> {
  const { apiUrl } = resolveRuntimeConfig(options.config);
  const jwt = createEnableBankingJwt(options.config, options.now);
  let response: Response;
  try {
    response = await options.fetcher(`${apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    throw new BankSyncError(
      "conflict",
      "Could not reach Enable Banking. Try syncing again shortly.",
      undefined,
      "provider_error",
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  if (!response.ok) {
    const errorBody = await parseErrorBody(response);
    const errorCode = extractErrorCode(errorBody);
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 410 ||
      AUTH_ERROR_CODES.has(errorCode)
    ) {
      throw new BankSyncError(
        "auth",
        "Your Open Banking session has expired or been revoked by your bank. Renew access to resume syncing.",
        undefined,
        "auth_failed",
      );
    }
    if (response.status === 429) {
      throw new BankSyncError(
        "rate-limit",
        "Your bank rate-limited this sync request. Ambial will retry automatically shortly.",
        undefined,
        "provider_error",
      );
    }
    throw new EnableBankingHttpError(response.status, errorCode);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new BankSyncError(
      "conflict",
      "Enable Banking returned an unreadable response. Try syncing again shortly.",
      undefined,
      "provider_error",
    );
  }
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

function parseDateOrTimestamp(value: unknown): { date: string; bookedAt: string | null } | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    return { date: trimmed, bookedAt: null };
  }

  const datePrefix = /^(\d{4})-(\d{2})-(\d{2})[T\s].+$/.exec(trimmed);
  if (!datePrefix) return null;
  const year = Number(datePrefix[1]);
  const month = Number(datePrefix[2]);
  const day = Number(datePrefix[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  const iso = parsed.toISOString();
  const date = iso.slice(0, 10);
  return date >= "0001-01-01" ? { date, bookedAt: iso } : null;
}

function canonicalTimestampWithTimezone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // Require full ISO-8601 date-time with explicit UTC or numeric timezone offset (reject date-only strings).
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(
    trimmed,
  );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  const iso = parsed.toISOString();
  return iso.slice(0, 10) >= "0001-01-01" ? iso : null;
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

/**
 * Parses an Enable Banking decimal string amount into exact bigint minor units
 * without ever passing through IEEE-754 floating-point arithmetic.
 */
function parseEnableBankingAmount(
  amountObj: EnableBankingAmount | null | undefined,
): Money<VerifiedConnectorCurrency> | null {
  if (
    !amountObj ||
    typeof amountObj.currency !== "string" ||
    !isVerifiedConnectorCurrency(amountObj.currency) ||
    typeof amountObj.amount !== "string"
  ) {
    return null;
  }
  const currency = amountObj.currency;
  const raw = amountObj.amount.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) return null;

  const sign = match[1] === "-" ? "-" : "";
  const rawWhole = match[2] ?? "0";
  const rawFrac = match[3] ?? "";
  const decimals = currencyDecimals(currency);

  // Reject any non-zero sub-minor digit rather than silently rounding or truncating money.
  if (rawFrac.length > decimals) {
    const excess = rawFrac.slice(decimals);
    if (/[^0]/.test(excess)) return null;
  }
  const trimmedFrac = rawFrac.slice(0, decimals);
  const whole = rawWhole.replace(/^0+(?=\d)/, "");
  const normalized =
    decimals === 0 || !trimmedFrac ? `${sign}${whole}` : `${sign}${whole}.${trimmedFrac}`;

  try {
    return parseMoney(normalized, currency);
  } catch {
    return null;
  }
}

function normalizeLogoUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function matchesHostSuffix(hostname: string, suffix: string): boolean {
  const host = hostname.toLowerCase();
  const target = suffix.toLowerCase();
  return host === target || host.endsWith(`.${target}`);
}

/**
 * Restricts bank authorisation redirects strictly to Enable Banking's hosted domains
 * or an exact hostname match against the configured API URL (never stripping to shared
 * public suffixes like `.co.uk`) so a tampered response cannot redirect to an unrelated origin.
 */
function validateAuthRedirectUrl(value: unknown, apiUrl: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new BankSyncError(
      "conflict",
      "Enable Banking did not return a bank authorisation URL.",
      undefined,
      "provider_error",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new BankSyncError(
      "conflict",
      "Enable Banking returned an invalid bank authorisation URL.",
      undefined,
      "provider_error",
    );
  }

  let apiHost = "";
  let apiIsLocal = false;
  try {
    const parsedApi = new URL(apiUrl);
    apiHost = parsedApi.hostname.toLowerCase();
    apiIsLocal = apiHost === "localhost" || apiHost === "127.0.0.1";
  } catch {
    apiHost = "";
  }

  const isDevLocalhost =
    process.env.NODE_ENV !== "production" &&
    apiIsLocal &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");

  if (isDevLocalhost) {
    return parsed.toString();
  }

  if (parsed.protocol !== "https:") {
    throw new BankSyncError(
      "conflict",
      "Enable Banking returned an insecure bank authorisation URL.",
      undefined,
      "provider_error",
    );
  }

  const allowedByTrustedSuffix = TRUSTED_AUTH_HOST_SUFFIXES.some((suffix) =>
    matchesHostSuffix(parsed.hostname, suffix),
  );
  const allowedByExactApiHost =
    Boolean(apiHost) && !apiIsLocal && parsed.hostname.toLowerCase() === apiHost;

  if (!allowedByTrustedSuffix && !allowedByExactApiHost) {
    throw new BankSyncError(
      "conflict",
      "Enable Banking returned an untrusted bank authorisation destination.",
      undefined,
      "provider_error",
    );
  }
  return parsed.toString();
}

/**
 * Derives a stable cross-session account identity namespaced by bank/country for non-global
 * identifiers so unrelated banks can never merge wallets. Returns null if only a volatile
 * session-scoped uid is present.
 */
function stableExternalAccountId(
  account: EnableBankingSessionAccount,
  aspspCountry: string,
  aspspName: string,
): string | null {
  const bankScope = `${aspspCountry}:${aspspName}`;
  if (typeof account.identification_hash === "string" && account.identification_hash.trim()) {
    return `eb:hash:${account.identification_hash.trim()}`;
  }
  const iban = account.account_id?.iban;
  if (typeof iban === "string" && iban.replace(/\s+/g, "").trim()) {
    return `eb:iban:${iban.replace(/\s+/g, "").toUpperCase()}`;
  }
  const bban = account.account_id?.bban;
  if (typeof bban === "string" && bban.replace(/\s+/g, "").trim()) {
    return `eb:bban:${bankScope}:${bban.replace(/\s+/g, "").toUpperCase()}`;
  }
  const otherId = account.account_id?.other?.identification;
  if (typeof otherId === "string" && otherId.trim()) {
    const scheme =
      typeof account.account_id?.other?.scheme_name === "string" &&
      account.account_id.other.scheme_name.trim()
        ? account.account_id.other.scheme_name.trim().toUpperCase()
        : "OTHER";
    return `eb:${scheme}:${bankScope}:${otherId.trim()}`;
  }
  if (Array.isArray(account.all_account_ids)) {
    for (const entry of account.all_account_ids) {
      if (typeof entry?.identification === "string" && entry.identification.trim()) {
        const scheme =
          typeof entry.scheme_name === "string" && entry.scheme_name.trim()
            ? entry.scheme_name.trim().toUpperCase()
            : "ID";
        const normalised = entry.identification.replace(/\s+/g, "").toUpperCase();
        return scheme === "IBAN"
          ? `eb:iban:${normalised}`
          : `eb:${scheme}:${bankScope}:${normalised}`;
      }
    }
  }
  return null;
}

function buildAccountDisplayName(
  account: EnableBankingSessionAccount,
  aspspName: string,
  currency: VerifiedConnectorCurrency,
): string {
  const details = typeof account.details === "string" ? account.details.trim() : "";
  const product = typeof account.product === "string" ? account.product.trim() : "";
  const holderName = typeof account.name === "string" ? account.name.trim() : "";
  const iban =
    typeof account.account_id?.iban === "string"
      ? account.account_id.iban.replace(/\s+/g, "").toUpperCase()
      : "";
  const bban =
    typeof account.account_id?.bban === "string"
      ? account.account_id.bban.replace(/\s+/g, "").toUpperCase()
      : "";

  const label = details || product || holderName;
  const base = label?.toLowerCase().includes(aspspName.toLowerCase())
    ? label
    : label
      ? `${aspspName} ${label}`
      : `${aspspName} ${currency}`;
  const tail = (iban || bban).slice(-4);
  const withTail = tail ? `${base} ••${tail}` : base;
  return withTail.slice(0, 120);
}

function isBookedBalanceType(value: string): value is BookedBalanceType {
  return (BOOKED_BALANCE_TYPES as readonly string[]).includes(value);
}

/**
 * Extracts all valid booked balances (CLBD or ITBD) matching the account currency, deduplicating
 * to one authoritative booked snapshot per effective date (CLBD preferred over ITBD on ties),
 * and returning both the freshest balance and all historical closing observations so prior-period
 * Balance Sheets remain reconcilable when newer interim balances coexist.
 */
function selectBookedBalances(
  balances: readonly EnableBankingBalance[],
  currency: VerifiedConnectorCurrency,
  observedAt: Date,
): { latest: BalanceSnapshot | null; observations: BalanceSnapshot[]; malformedCount: number } {
  const observedIso = observedAt.toISOString();
  const observedDate = observedIso.slice(0, 10);

  type Candidate = {
    type: BookedBalanceType;
    minorUnits: bigint;
    effectiveDate: string;
    hasExplicitDate: boolean;
  };

  const candidates: Candidate[] = [];
  let malformedCount = 0;
  for (const item of balances) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      malformedCount++;
      continue;
    }
    const rawType =
      typeof item.balance_type === "string" ? item.balance_type.trim().toUpperCase() : "";
    const amountObj = item.balance_amount;
    if (!rawType || !amountObj || typeof amountObj !== "object" || Array.isArray(amountObj)) {
      malformedCount++;
      continue;
    }
    const rawCurrency =
      typeof amountObj.currency === "string" ? amountObj.currency.trim().toUpperCase() : "";
    if (!/^[A-Z]{3}$/.test(rawCurrency)) {
      malformedCount++;
      continue;
    }
    // Silently skip valid balances denominated in another currency (e.g. a secondary currency entry).
    if (rawCurrency !== currency) continue;

    const parsedAmount = parseEnableBankingAmount(amountObj);
    if (!parsedAmount) {
      malformedCount++;
      continue;
    }
    if (!isBookedBalanceType(rawType)) continue;

    const hasRefDate =
      item.reference_date !== undefined &&
      item.reference_date !== null &&
      (typeof item.reference_date !== "string" || item.reference_date.trim() !== "");
    const parsedRefDate = hasRefDate ? parseDateOrTimestamp(item.reference_date) : null;
    if (hasRefDate && !parsedRefDate) {
      malformedCount++;
      continue;
    }

    const hasLastChange =
      item.last_change_date_time !== undefined &&
      item.last_change_date_time !== null &&
      (typeof item.last_change_date_time !== "string" || item.last_change_date_time.trim() !== "");
    const parsedLastChange = hasLastChange
      ? parseDateOrTimestamp(item.last_change_date_time)
      : null;
    if (hasLastChange && !parsedLastChange) {
      malformedCount++;
      continue;
    }
    if (parsedLastChange && parsedLastChange.date > observedDate) {
      malformedCount++;
      continue;
    }

    const effectiveDate = parsedRefDate?.date ?? parsedLastChange?.date ?? observedDate;
    // Reject future-dated balances that exceed the observation date.
    if (effectiveDate > observedDate) {
      malformedCount++;
      continue;
    }

    candidates.push({
      type: rawType,
      minorUnits: parsedAmount.minorUnits,
      effectiveDate,
      hasExplicitDate: Boolean(parsedRefDate || parsedLastChange),
    });
  }

  candidates.sort((a, b) => {
    const byDate = b.effectiveDate.localeCompare(a.effectiveDate);
    if (byDate !== 0) return byDate;
    if (a.hasExplicitDate !== b.hasExplicitDate) return a.hasExplicitDate ? -1 : 1;
    return BOOKED_BALANCE_TYPES.indexOf(a.type) - BOOKED_BALANCE_TYPES.indexOf(b.type);
  });

  // Preserve the single best booked observation per effective date (ordered newest-first).
  const byDate = new Map<string, BalanceSnapshot>();
  for (const c of candidates) {
    if (!byDate.has(c.effectiveDate)) {
      byDate.set(c.effectiveDate, {
        minorUnits: c.minorUnits,
        effectiveDate: c.effectiveDate,
        observedAtIso: observedIso,
      });
    }
  }
  const observations = [...byDate.values()];
  return { latest: observations[0] ?? null, observations, malformedCount };
}

function cleanTextParts(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim())
      .join(" ")
      .trim();
  }
  return "";
}

export function createEnableBankingConnector(
  configOverride?: EnableBankingConfig,
): OAuthBankTransactionConnector {
  async function bestEffortDeleteSession(
    sessionId: string,
    fetcher: typeof fetch,
    now: () => Date,
  ): Promise<void> {
    const trimmed = sessionId.trim();
    if (!trimmed) return;
    try {
      await enableBankingRequest<void>("DELETE", `/sessions/${encodeURIComponent(trimmed)}`, {
        fetcher,
        config: configOverride,
        now,
      });
    } catch {
      // Best-effort remote consent revocation; never mask the primary error or block local cleanup.
    }
  }

  return {
    authKind: "oauth",
    dataKind: "bank-transactions",
    statementProvider: "enable-banking",
    descriptor: {
      id: "enable-banking",
      name: "Enable Banking (UK & EU Open Banking)",
      authKind: "oauth",
      dataKind: "bank-transactions",
      available: true,
      setupHint:
        "Connect UK and European bank accounts (Revolut, Monzo, Wise, Barclays, ING, Bunq and 2,500+ banks) via Enable Banking Open Banking.",
      docsUrl: "https://enablebanking.com/docs/api/reference/",
    },

    isConfigured(): boolean {
      return isEnableBankingConfigured(configOverride);
    },

    async listInstitutions(
      countryCode: string,
      fetcher: typeof fetch = fetch,
      now: () => Date = () => new Date(),
    ): Promise<OAuthInstitution[]> {
      const cc = countryCode.trim().toUpperCase();
      if (!isOAuthCountryCode(cc)) {
        throw new BankSyncError("validation", "Choose a valid two-letter country code.");
      }

      let payload: { aspsps?: EnableBankingAspsp[] };
      try {
        payload = await enableBankingRequest<{ aspsps?: EnableBankingAspsp[] }>(
          "GET",
          `/aspsps?country=${encodeURIComponent(cc)}`,
          { fetcher, config: configOverride, now },
        );
      } catch (error) {
        if (error instanceof BankSyncError) throw error;
        throw new BankSyncError(
          "conflict",
          "Could not load the list of supported banks from Enable Banking. Try again shortly.",
          undefined,
          "provider_error",
        );
      }

      if (!Array.isArray(payload?.aspsps)) {
        throw new BankSyncError(
          "conflict",
          "Enable Banking returned an unexpected institutions payload.",
          undefined,
          "provider_error",
        );
      }

      const institutions: OAuthInstitution[] = [];
      const seen = new Set<string>();
      for (const raw of payload.aspsps) {
        const name = typeof raw.name === "string" ? raw.name.trim() : "";
        const country = typeof raw.country === "string" ? raw.country.trim().toUpperCase() : cc;
        if (!name || !isOAuthCountryCode(country)) continue;
        const dedupKey = `${country}\0${name}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        const rawPsuTypes = Array.isArray(raw.psu_types) ? raw.psu_types : [];
        const psuTypes = rawPsuTypes.filter((value): value is OAuthPsuType =>
          isOAuthPsuType(value),
        );
        const maxConsent =
          typeof raw.maximum_consent_validity === "number" &&
          Number.isFinite(raw.maximum_consent_validity) &&
          raw.maximum_consent_validity > 0
            ? Math.trunc(raw.maximum_consent_validity)
            : undefined;

        institutions.push({
          id: name,
          name,
          countryCode: country,
          logoUrl: normalizeLogoUrl(raw.logo),
          psuTypes: psuTypes.length ? psuTypes : ["business", "personal"],
          ...(maxConsent ? { maximumConsentValiditySeconds: maxConsent } : {}),
          ...(raw.beta === true ? { beta: true } : {}),
        });
      }

      return institutions.sort((a, b) => a.name.localeCompare(b.name));
    },

    async startAuthorization(
      input: OAuthStartInput,
      fetcher: typeof fetch = fetch,
      now: () => Date = () => new Date(),
    ): Promise<OAuthStartResult> {
      const institutionName = input.institutionId.trim();
      const country = input.countryCode.trim().toUpperCase();
      if (!institutionName) {
        throw new BankSyncError("validation", "Choose a bank to connect.");
      }
      if (!isOAuthCountryCode(country)) {
        throw new BankSyncError("validation", "Choose a valid two-letter country code.");
      }
      if (!isOAuthPsuType(input.psuType)) {
        throw new BankSyncError("validation", "Choose either a business or personal bank account.");
      }

      const { apiUrl } = resolveRuntimeConfig(configOverride);
      const maxAllowed =
        typeof input.maximumConsentValiditySeconds === "number" &&
        Number.isFinite(input.maximumConsentValiditySeconds) &&
        input.maximumConsentValiditySeconds > 0
          ? Math.max(
              3600,
              Math.trunc(input.maximumConsentValiditySeconds) - CONSENT_SAFETY_MARGIN_SECONDS,
            )
          : DEFAULT_CONSENT_VALIDITY_SECONDS;
      const validitySeconds = Math.min(
        DEFAULT_CONSENT_VALIDITY_SECONDS - CONSENT_SAFETY_MARGIN_SECONDS,
        maxAllowed,
      );
      const validUntil = new Date(now().getTime() + validitySeconds * 1000).toISOString();

      let payload: { url?: unknown };
      try {
        payload = await enableBankingRequest<{ url?: unknown }>("POST", "/auth", {
          body: {
            access: {
              balances: true,
              transactions: true,
              valid_until: validUntil,
            },
            aspsp: {
              name: institutionName,
              country,
            },
            state: input.state,
            redirect_url: input.redirectUrl,
            psu_type: input.psuType,
          },
          fetcher,
          config: configOverride,
          now,
        });
      } catch (error) {
        if (error instanceof BankSyncError) throw error;
        throw new BankSyncError(
          "conflict",
          `Could not start bank authorisation with ${institutionName}. Check that the account type (${input.psuType}) is supported and try again.`,
          undefined,
          "provider_error",
        );
      }

      const authUrl = validateAuthRedirectUrl(payload?.url, apiUrl);
      return { authUrl, state: input.state };
    },

    async completeAuthorization(
      input: OAuthCompleteInput,
      fetcher: typeof fetch = fetch,
      now: () => Date = () => new Date(),
    ): Promise<OAuthCompleteResult> {
      const code = input.code.trim();
      if (!code) {
        throw new BankSyncError(
          "validation",
          "Missing authorisation code from bank callback.",
          undefined,
          "invalid_callback",
        );
      }

      let session: EnableBankingSessionResponse;
      try {
        session = await enableBankingRequest<EnableBankingSessionResponse>("POST", "/sessions", {
          body: { code },
          fetcher,
          config: configOverride,
          now,
        });
      } catch (error) {
        if (error instanceof BankSyncError) throw error;
        throw new BankSyncError(
          "conflict",
          "Could not complete bank authorisation. Please start the connection again.",
          undefined,
          "provider_error",
        );
      }

      const sessionId = typeof session?.session_id === "string" ? session.session_id.trim() : "";
      if (!sessionId) {
        throw new BankSyncError(
          "conflict",
          "Enable Banking did not return a valid session ID.",
          undefined,
          "provider_error",
        );
      }

      try {
        if (!Array.isArray(session.accounts)) {
          throw new BankSyncError(
            "conflict",
            "Enable Banking returned an unexpected session accounts payload.",
            undefined,
            "provider_error",
          );
        }

        const rawAspspName =
          typeof session.aspsp?.name === "string" ? session.aspsp.name.trim() : "";
        const rawAspspCountry =
          typeof session.aspsp?.country === "string"
            ? session.aspsp.country.trim().toUpperCase()
            : "";
        if (!rawAspspName || !isOAuthCountryCode(rawAspspCountry)) {
          throw new BankSyncError(
            "conflict",
            "Enable Banking returned a session without valid bank identity metadata.",
            undefined,
            "provider_error",
          );
        }
        const aspspName = rawAspspName;
        const aspspCountry = rawAspspCountry;

        if (!isOAuthPsuType(session.psu_type)) {
          throw new BankSyncError(
            "conflict",
            "Enable Banking returned a session without a valid account type.",
            undefined,
            "provider_error",
          );
        }
        const psuType: OAuthPsuType = session.psu_type;
        if (input.expectedPsuType && psuType !== input.expectedPsuType) {
          throw new BankSyncError(
            "conflict",
            "Authorised account type does not match the account type you selected. Please try connecting again.",
            undefined,
            "account_mismatch",
          );
        }

        const consentExpiresAt = canonicalTimestampWithTimezone(session.access?.valid_until);
        if (!consentExpiresAt || Date.parse(consentExpiresAt) <= now().getTime()) {
          throw new BankSyncError(
            "conflict",
            "Enable Banking returned a session with an invalid or already-expired consent date.",
            undefined,
            "provider_error",
          );
        }

        if (
          input.expectedCountryCode &&
          aspspCountry !== input.expectedCountryCode.trim().toUpperCase()
        ) {
          throw new BankSyncError(
            "conflict",
            "Authorised bank country does not match the bank you selected. Please try connecting again.",
            undefined,
            "account_mismatch",
          );
        }
        if (input.expectedInstitutionId && aspspName !== input.expectedInstitutionId.trim()) {
          throw new BankSyncError(
            "conflict",
            "Authorised bank does not match the bank you selected. Please try connecting again.",
            undefined,
            "account_mismatch",
          );
        }

        const accounts: DiscoveredAccount[] = [];
        for (const rawAccount of session.accounts) {
          const uid = typeof rawAccount.uid === "string" ? rawAccount.uid.trim() : "";
          const rawCurrency =
            typeof rawAccount.currency === "string" ? rawAccount.currency.trim().toUpperCase() : "";
          if (!uid || !isVerifiedConnectorCurrency(rawCurrency)) continue;

          const externalAccountId = stableExternalAccountId(rawAccount, aspspCountry, aspspName);
          if (!externalAccountId) continue;
          const accountName = buildAccountDisplayName(rawAccount, aspspName, rawCurrency);

          let latestBalanceMinorUnits: bigint | null = null;
          let latestBalanceDate: string | null = null;
          let latestBalanceAt: string | null = null;
          let balanceObservations: BalanceSnapshot[] = [];
          try {
            const balancePayload = await enableBankingRequest<{
              balances?: EnableBankingBalance[];
            }>("GET", `/accounts/${encodeURIComponent(uid)}/balances`, {
              fetcher,
              config: configOverride,
              now,
            });
            const observedAt = now();
            if (Array.isArray(balancePayload?.balances)) {
              const selected = selectBookedBalances(
                balancePayload.balances,
                rawCurrency,
                observedAt,
              );
              if (selected.latest) {
                latestBalanceMinorUnits = selected.latest.minorUnits;
                latestBalanceDate = selected.latest.effectiveDate;
                latestBalanceAt = selected.latest.observedAtIso;
                balanceObservations = selected.observations;
              }
            }
          } catch (error) {
            if (error instanceof BankSyncError && error.code === "auth") throw error;
          }

          accounts.push({
            externalAccountId,
            externalSubId: uid,
            accountName,
            currency: rawCurrency,
            latestBalanceMinorUnits,
            latestBalanceDate,
            latestBalanceAt,
            ...(balanceObservations.length ? { balanceObservations } : {}),
          });
        }

        if (!accounts.length) {
          throw new BankSyncError(
            "validation",
            `No supported GBP, EUR or USD accounts were authorised on ${aspspName}.`,
            undefined,
            "unsupported_accounts",
          );
        }

        // Disambiguate duplicate display names within the same bank session.
        const counts = new Map<string, number>();
        for (const acc of accounts) {
          const key = `${acc.accountName}\0${acc.currency}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        for (const acc of accounts) {
          const key = `${acc.accountName}\0${acc.currency}`;
          if ((counts.get(key) ?? 0) > 1) {
            const suffix = ` (${(acc.externalSubId ?? acc.externalAccountId).slice(0, 6)})`;
            acc.accountName = `${acc.accountName.slice(0, 120 - suffix.length)}${suffix}`;
          }
        }

        return {
          displayName: aspspName.slice(0, 120),
          principalId: `eb:${aspspCountry}:${aspspName}:${psuType}`,
          accounts,
          credentials: {
            sessionId,
            aspspName,
            aspspCountry,
            psuType,
          },
          consentExpiresAt,
          metadata: {
            aspspName,
            aspspCountry,
            psuType,
          },
        };
      } catch (error) {
        // Never leak an orphaned active Enable Banking session when post-session validation fails.
        await bestEffortDeleteSession(sessionId, fetcher, now);
        throw error;
      }
    },

    async revokeSession(
      credentials: Record<string, unknown>,
      fetcher: typeof fetch = fetch,
      now: () => Date = () => new Date(),
    ): Promise<void> {
      const sessionId =
        typeof credentials.sessionId === "string" ? credentials.sessionId.trim() : "";
      await bestEffortDeleteSession(sessionId, fetcher, now);
    },

    async syncAccount(
      credentials: Record<string, unknown>,
      account: AccountSyncTarget,
      window: SyncDateWindow,
      fetcher: typeof fetch = fetch,
      now: () => Date = () => new Date(),
    ): Promise<SyncedAccountResult> {
      const sessionId =
        typeof credentials.sessionId === "string" ? credentials.sessionId.trim() : "";
      const accountUid = account.externalSubId?.trim() ?? "";
      if (!sessionId || !accountUid) {
        throw new BankSyncError(
          "auth",
          "Open Banking session details are missing for this account. Renew access to continue syncing.",
          undefined,
          "auth_failed",
        );
      }

      const { maxPagesPerSync } = resolveRuntimeConfig(configOverride);
      const warnings: string[] = [];
      let unresolvedFromDate: string | null = null;
      const markUnresolved = (date: string | null) => {
        let clamped = date ?? window.fromDate;
        if (clamped < window.fromDate) clamped = window.fromDate;
        if (!unresolvedFromDate || clamped < unresolvedFromDate) {
          unresolvedFromDate = clamped;
        }
      };

      const rawTransactions: EnableBankingTransaction[] = [];
      let requestsUsed = 0;
      let nextResumeDate: string | null = null;
      let restrictedHistoryFallback = false;
      let lastCompletedChunkToDate: string | null = null;

      // Probe the full range once (normal accounts finish in 1 pass); if a multi-day range overflows
      // the probe cap, immediately split into 7-day chunks (and 1-day chunks if a 7-day chunk overflows)
      // so every sync run commits completed earlier days and advances `nextResumeDate` forward.
      const buildBoundedChunks = (fromDate: string, toDate: string, spanDays: number) => {
        const result: SyncDateWindow[] = [];
        let cursor = fromDate;
        while (cursor <= toDate) {
          const end = addDaysIso(cursor, spanDays - 1);
          const clampedEnd = end > toDate ? toDate : end;
          result.push({ fromDate: cursor, toDate: clampedEnd });
          cursor = addDaysIso(clampedEnd, 1);
        }
        return result;
      };

      // When resuming a budget-capped backfill, give the resumed first day its FULL request budget
      // immediately (skipping multi-week/weekly probes) so dense single days up to maxPagesPerSync never stall.
      const queue: SyncDateWindow[] = window.resumingBackfill
        ? [
            { fromDate: window.fromDate, toDate: window.fromDate },
            ...(window.fromDate < window.toDate
              ? buildBoundedChunks(addDaysIso(window.fromDate, 1), window.toDate, 7)
              : []),
          ]
        : [{ fromDate: window.fromDate, toDate: window.toDate }];

      while (queue.length > 0) {
        const chunk = queue.shift();
        if (!chunk) break;

        if (requestsUsed >= maxPagesPerSync) {
          warnings.push(
            `Reached the per-sync page limit for ${account.accountName} at ${chunk.fromDate}; run sync again to continue.`,
          );
          markUnresolved(chunk.fromDate);
          nextResumeDate = chunk.fromDate;
          break;
        }

        const chunkDays =
          Math.round(
            (Date.parse(`${chunk.toDate}T00:00:00Z`) - Date.parse(`${chunk.fromDate}T00:00:00Z`)) /
              86_400_000,
          ) + 1;
        const probeCap = Math.max(2, Math.min(8, Math.floor(maxPagesPerSync / 4)));
        const chunkPageLimit = chunkDays > 1 ? probeCap : maxPagesPerSync - requestsUsed;

        const chunkItems: EnableBankingTransaction[] = [];
        const seenKeys = new Set<string>();
        let continuationKey: string | null = null;
        let strategyMode: "date-range" | "longest-with-from" | "longest-only" = "date-range";
        let chunkFallbackUsed = false;
        let chunkCompleted = false;
        let budgetHitOnChunk = false;
        let chunkPages = 0;

        while (true) {
          if (requestsUsed >= maxPagesPerSync || chunkPages >= chunkPageLimit) {
            budgetHitOnChunk = true;
            break;
          }
          requestsUsed++;
          chunkPages++;

          const query = new URLSearchParams({ transaction_status: "BOOK" });
          if (strategyMode === "date-range") {
            query.set("date_from", chunk.fromDate);
            query.set("date_to", chunk.toDate);
          } else if (strategyMode === "longest-with-from") {
            query.set("strategy", "longest");
            query.set("date_from", chunk.fromDate);
          } else {
            query.set("strategy", "longest");
          }
          if (continuationKey) {
            query.set("continuation_key", continuationKey);
          }

          let page: { transactions?: EnableBankingTransaction[]; continuation_key?: unknown };
          try {
            page = await enableBankingRequest<{
              transactions?: EnableBankingTransaction[];
              continuation_key?: unknown;
            }>(
              "GET",
              `/accounts/${encodeURIComponent(accountUid)}/transactions?${query.toString()}`,
              { fetcher, config: configOverride, now },
            );
          } catch (error) {
            if (
              error instanceof EnableBankingHttpError &&
              error.errorCode === "WRONG_TRANSACTIONS_PERIOD" &&
              !continuationKey &&
              strategyMode !== "longest-only"
            ) {
              strategyMode = strategyMode === "date-range" ? "longest-with-from" : "longest-only";
              chunkFallbackUsed = true;
              continue;
            }
            if (error instanceof BankSyncError) throw error;
            throw new BankSyncError(
              "conflict",
              "Failed to fetch transactions from Enable Banking. Try syncing again shortly.",
              undefined,
              "provider_error",
            );
          }

          if (!Array.isArray(page?.transactions)) {
            throw new BankSyncError(
              "conflict",
              "Enable Banking returned an unexpected transactions payload.",
              undefined,
              "provider_error",
            );
          }
          chunkItems.push(...page.transactions);

          // Reject malformed non-string continuation_key rather than silently treating pagination as complete.
          if (page.continuation_key !== undefined && page.continuation_key !== null) {
            if (typeof page.continuation_key !== "string") {
              warnings.push(
                `Stopped paginating ${account.accountName} after receiving invalid pagination metadata.`,
              );
              markUnresolved(chunk.fromDate);
              break;
            }
            const nextKey = page.continuation_key.trim();
            if (!nextKey) {
              chunkCompleted = true;
              break;
            }
            if (seenKeys.has(nextKey)) {
              warnings.push(
                `Stopped paginating ${account.accountName} after detecting a repeated continuation key.`,
              );
              markUnresolved(chunk.fromDate);
              break;
            }
            seenKeys.add(nextKey);
            continuationKey = nextKey;
          } else {
            chunkCompleted = true;
            break;
          }
        }

        if (chunkCompleted) {
          rawTransactions.push(...chunkItems);
          if (chunkFallbackUsed) {
            restrictedHistoryFallback = true;
            // Preserve the unresolved boundary whenever the bank rejected the full requested period
            // so incomplete restricted history is never marked reconciled.
            warnings.push(
              `${account.accountName}: your bank restricted the requested history range; imported the longest period available.`,
            );
            markUnresolved(chunk.fromDate);
            break;
          }
          lastCompletedChunkToDate = chunk.toDate;
          continue;
        }

        if (budgetHitOnChunk) {
          if (chunkDays > 1 && requestsUsed < maxPagesPerSync) {
            const subSpan = chunkDays > 7 ? 7 : 1;
            queue.unshift(...buildBoundedChunks(chunk.fromDate, chunk.toDate, subSpan));
            continue;
          }
          if (chunkDays > 1 || chunkPages < maxPagesPerSync) {
            warnings.push(
              `Reached the per-sync page limit for ${account.accountName} at ${chunk.fromDate}; run sync again to continue.`,
            );
            nextResumeDate = chunk.fromDate;
          } else {
            warnings.push(
              `Transactions on ${chunk.fromDate} for ${account.accountName} exceeded the per-sync page limit and require manual CSV import.`,
            );
          }
          markUnresolved(chunk.fromDate);
          break;
        }

        // Cycle or malformed pagination halt inside chunk: keep unresolved marker and stop processing later chunks.
        break;
      }

      // Fetch balances AFTER transactions and record actual completion time.
      // Surface non-auth balance fetch errors as warnings so the run is marked partial instead of succeeded.
      let balanceObservedAt: Date | null = null;
      let balanceFetchFailed = false;
      const balancePayload = await enableBankingRequest<{ balances?: EnableBankingBalance[] }>(
        "GET",
        `/accounts/${encodeURIComponent(accountUid)}/balances`,
        { fetcher, config: configOverride, now },
      )
        .then((res) => {
          balanceObservedAt = now();
          return res;
        })
        .catch((error) => {
          if (error instanceof BankSyncError && error.code === "auth") throw error;
          balanceFetchFailed = true;
          warnings.push(
            `Could not refresh the booked balance snapshot for ${account.accountName}; transactions were still synced.`,
          );
          return null;
        });

      const transactions: NormalizedBankTransaction[] = [];
      let earliestBookedInWindowDate: string | null = null;
      for (const item of rawTransactions) {
        if (!item || typeof item !== "object") {
          warnings.push("Skipped a malformed bank transaction entry.");
          markUnresolved(null);
          continue;
        }
        // Extract and range-filter determinable dates FIRST so out-of-window rows (even with
        // missing/malformed statuses) never expand unresolvedFromDate.
        const hasBookingDate =
          item.booking_date !== undefined &&
          item.booking_date !== null &&
          (typeof item.booking_date !== "string" || item.booking_date.trim() !== "");
        const parsedBooking = hasBookingDate ? parseDateOrTimestamp(item.booking_date) : null;
        const parsedFallbackDate = hasBookingDate
          ? null
          : (parseDateOrTimestamp(item.value_date) ?? parseDateOrTimestamp(item.transaction_date));
        const parsedDate = parsedBooking ?? parsedFallbackDate;
        const determinableDate = parsedDate?.date ?? null;

        if (
          determinableDate &&
          (determinableDate < window.fromDate || determinableDate > window.toDate)
        ) {
          continue;
        }

        if (typeof item.status !== "string" || !item.status.trim()) {
          warnings.push("Skipped a malformed bank transaction missing its booking status.");
          markUnresolved(determinableDate);
          continue;
        }
        const status = item.status.trim().toUpperCase();
        if (status !== "BOOK") {
          if (!KNOWN_NON_SETTLED_STATUSES.has(status)) {
            warnings.push("Skipped a bank transaction with an unrecognised booking status.");
            markUnresolved(determinableDate);
          }
          continue;
        }

        if (hasBookingDate && !parsedBooking) {
          warnings.push("Skipped a booked bank transaction with an invalid booking date.");
          markUnresolved(null);
          continue;
        }

        const completedDate = determinableDate;
        if (!completedDate) {
          warnings.push("Skipped a booked bank transaction with an invalid or missing date.");
          markUnresolved(null);
          continue;
        }

        // Track earliest determinable booked date BEFORE row-level validation so restricted-history
        // coverage includes dates where a malformed row was skipped.
        if (!earliestBookedInWindowDate || completedDate < earliestBookedInWindowDate) {
          earliestBookedInWindowDate = completedDate;
        }

        // Require stable entry_reference (preserved in full without truncation); never fall back to volatile transaction_id.
        const externalId =
          typeof item.entry_reference === "string" && item.entry_reference.trim()
            ? item.entry_reference.trim()
            : "";
        if (!externalId) {
          warnings.push(
            `Skipped a booked bank transaction on ${completedDate} missing a stable entry reference.`,
          );
          markUnresolved(completedDate);
          continue;
        }

        const parsedAmount = parseEnableBankingAmount(item.transaction_amount);
        if (!parsedAmount || parsedAmount.currency !== account.currency) {
          warnings.push(
            `Skipped booked bank transaction on ${completedDate} because its amount or currency did not match ${account.currency}.`,
          );
          markUnresolved(completedDate);
          continue;
        }
        if (parsedAmount.minorUnits <= 0n) {
          warnings.push(
            `Skipped booked bank transaction on ${completedDate} with a non-positive directional amount.`,
          );
          markUnresolved(completedDate);
          continue;
        }

        const indicator =
          typeof item.credit_debit_indicator === "string"
            ? item.credit_debit_indicator.trim().toUpperCase()
            : "";
        if (indicator !== "CRDT" && indicator !== "DBIT") {
          warnings.push(
            `Skipped booked bank transaction on ${completedDate} with an unrecognised debit/credit indicator.`,
          );
          markUnresolved(completedDate);
          continue;
        }

        const signedMinor =
          indicator === "DBIT" ? -parsedAmount.minorUnits : parsedAmount.minorUnits;

        const counterpartyName =
          indicator === "DBIT"
            ? cleanTextParts(item.creditor?.name)
            : cleanTextParts(item.debtor?.name);
        const remittance = cleanTextParts(item.remittance_information);
        const note = cleanTextParts(item.note);
        const referenceNumber = cleanTextParts(item.reference_number);
        const description =
          counterpartyName ||
          remittance ||
          note ||
          referenceNumber ||
          (indicator === "DBIT" ? "Bank payment" : "Bank receipt");
        const reference = referenceNumber || remittance || note;

        transactions.push({
          externalId,
          completedDate,
          bookedAt: parsedDate?.bookedAt ?? null,
          amount: { currency: account.currency, minorUnits: signedMinor } satisfies Money,
          description: description.slice(0, 200),
          reference: reference.slice(0, 200),
          // Reconcile against authoritative booked balance observations from /balances rather than
          // sporadic bank running balances without intra-day chronological timestamps.
          balanceAfter: null,
        });
      }

      let selectedBalances: {
        latest: BalanceSnapshot | null;
        observations: BalanceSnapshot[];
        malformedCount: number;
      } | null = null;
      if (!balanceFetchFailed) {
        if (
          !balancePayload ||
          typeof balancePayload !== "object" ||
          Array.isArray(balancePayload) ||
          !Array.isArray(balancePayload.balances)
        ) {
          warnings.push(
            `Could not refresh the booked balance snapshot for ${account.accountName}; transactions were still synced.`,
          );
        } else if (balanceObservedAt) {
          selectedBalances = selectBookedBalances(
            balancePayload.balances,
            account.currency,
            balanceObservedAt,
          );
          if (selectedBalances.malformedCount > 0) {
            warnings.push(
              `Skipped malformed balance entries for ${account.accountName}; transactions were still synced.`,
            );
          }
        }
      }

      const sortedTransactions = transactions.sort(
        (a, b) =>
          a.completedDate.localeCompare(b.completedDate) ||
          (a.bookedAt ?? "").localeCompare(b.bookedAt ?? "") ||
          a.externalId.localeCompare(b.externalId),
      );
      // Preserve earlier completed chunks when a later chunk triggers restricted-history fallback.
      const coveredFromDate = lastCompletedChunkToDate
        ? window.fromDate
        : restrictedHistoryFallback
          ? earliestBookedInWindowDate
          : null;
      const coveredToDate = restrictedHistoryFallback
        ? earliestBookedInWindowDate || lastCompletedChunkToDate
          ? window.toDate
          : null
        : lastCompletedChunkToDate;

      return {
        transactions: sortedTransactions,
        latestBalanceMinorUnits: selectedBalances?.latest
          ? selectedBalances.latest.minorUnits
          : null,
        latestBalanceDate: selectedBalances?.latest ? selectedBalances.latest.effectiveDate : null,
        latestBalanceAt: selectedBalances?.latest ? selectedBalances.latest.observedAtIso : null,
        ...(selectedBalances?.observations.length
          ? { balanceObservations: selectedBalances.observations }
          : {}),
        ...(warnings.length ? { warnings } : {}),
        ...(unresolvedFromDate ? { unresolvedFromDate } : {}),
        ...(nextResumeDate ? { nextResumeDate } : {}),
        ...(coveredFromDate && coveredToDate ? { coveredFromDate, coveredToDate } : {}),
      };
    },
  };
}

export const enableBankingConnector: OAuthBankTransactionConnector = createEnableBankingConnector();
