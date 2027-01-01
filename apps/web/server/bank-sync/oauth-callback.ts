import "server-only";

import { type BankConnectorId, isValidConnectorSlug } from "../../lib/bank-sync";
import { BankSyncCryptoError } from "./crypto";
import { defaultBankConnectorRegistry } from "./registry";
import { type BankConnectorRegistryMap, BankSyncError } from "./types";

export type OAuthCallbackDeps = {
  getUser: () => Promise<{ id: string } | null>;
  abortOAuthState: (
    userId: string,
    connectorId: BankConnectorId,
    state: string,
  ) => Promise<{ companyId: string } | null>;
  completeOAuthCallback: (
    userId: string,
    connectorId: BankConnectorId,
    input: { code: string; state: string },
  ) => Promise<{
    companyId: string;
    isReconnect: boolean;
    sync: {
      status: string;
      importedCount: number;
      duplicateCount: number;
    };
  }>;
  revalidateCompanyPaths?: (companyId: string) => void;
  registry?: BankConnectorRegistryMap;
};

export type OAuthCallbackResponse =
  | { kind: "json"; status: number; body: { error: string } }
  | { kind: "redirect"; location: string };

function canonicalOrigin(requestUrl: string): string | null {
  const configured = process.env.AMBIAL_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (process.env.NODE_ENV === "production") {
        return parsed.protocol === "https:" ? parsed.origin : null;
      }
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
      return null;
    } catch {
      return null;
    }
  }
  // Fail closed in production when AMBIAL_URL is missing so request Host headers are never trusted.
  if (process.env.NODE_ENV === "production") {
    return null;
  }
  return new URL(requestUrl).origin;
}

function companyBankAccountsPath(companyId: string, params: URLSearchParams): string {
  return `/app/companies/${encodeURIComponent(companyId)}/bank-accounts?${params.toString()}`;
}

export async function handleBankOAuthCallback(
  request: Request,
  rawConnectorId: string,
  deps: OAuthCallbackDeps,
): Promise<OAuthCallbackResponse> {
  const origin = canonicalOrigin(request.url);
  if (!origin) {
    return {
      kind: "json",
      status: 500,
      body: { error: "Server AMBIAL_URL must be configured with HTTPS in production." },
    };
  }

  const registry = deps.registry ?? defaultBankConnectorRegistry;
  const connectorId = typeof rawConnectorId === "string" ? rawConnectorId.trim() : "";
  const registered =
    isValidConnectorSlug(connectorId) && Object.hasOwn(registry, connectorId)
      ? registry[connectorId]
      : undefined;
  if (registered?.authKind !== "oauth") {
    return {
      kind: "json",
      status: 404,
      body: { error: "Unknown OAuth bank connector." },
    };
  }

  const user = await deps.getUser();
  if (!user) {
    return { kind: "redirect", location: new URL("/app/login", origin).toString() };
  }

  const url = new URL(request.url);
  const code = url.searchParams.get("code")?.trim() ?? "";
  const state = url.searchParams.get("state")?.trim() ?? "";
  const providerError = url.searchParams.get("error")?.trim() ?? "";

  if (providerError) {
    const aborted = state ? await deps.abortOAuthState(user.id, connectorId, state) : null;
    if (!aborted) {
      return { kind: "redirect", location: new URL("/app", origin).toString() };
    }
    const codeKey =
      providerError.toLowerCase() === "access_denied" ? "cancelled" : "provider_error";
    const params = new URLSearchParams({ oauth_error: codeKey });
    return {
      kind: "redirect",
      location: new URL(companyBankAccountsPath(aborted.companyId, params), origin).toString(),
    };
  }

  if (!code || !state) {
    const aborted = state ? await deps.abortOAuthState(user.id, connectorId, state) : null;
    if (!aborted) {
      return { kind: "redirect", location: new URL("/app", origin).toString() };
    }
    const params = new URLSearchParams({ oauth_error: "invalid_callback" });
    return {
      kind: "redirect",
      location: new URL(companyBankAccountsPath(aborted.companyId, params), origin).toString(),
    };
  }

  try {
    const result = await deps.completeOAuthCallback(user.id, connectorId, { code, state });
    deps.revalidateCompanyPaths?.(result.companyId);

    const params = new URLSearchParams({
      oauth_status: result.sync.status,
      oauth_mode: result.isReconnect ? "renewed" : "connected",
      imported: String(result.sync.importedCount),
      duplicates: String(result.sync.duplicateCount),
    });
    return {
      kind: "redirect",
      location: new URL(companyBankAccountsPath(result.companyId, params), origin).toString(),
    };
  } catch (error) {
    const companyId = error instanceof BankSyncError ? error.companyId : undefined;
    if (!companyId) {
      return { kind: "redirect", location: new URL("/app", origin).toString() };
    }
    const errorKey =
      error instanceof BankSyncError
        ? (error.reason ??
          (error.code === "auth"
            ? "auth_failed"
            : error.code === "validation"
              ? "invalid_callback"
              : "provider_error"))
        : error instanceof BankSyncCryptoError
          ? "config_error"
          : "unexpected";
    const params = new URLSearchParams({ oauth_error: errorKey });
    return {
      kind: "redirect",
      location: new URL(companyBankAccountsPath(companyId, params), origin).toString(),
    };
  }
}
