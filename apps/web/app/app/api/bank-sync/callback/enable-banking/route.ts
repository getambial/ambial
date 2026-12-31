import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import {
  abortBankOAuthState,
  BankSyncCryptoError,
  BankSyncError,
  completeBankOAuthCallback,
} from "@/server/bank-sync";
import { getUser } from "@/server/session";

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

function redirectTo(origin: string, path: string): NextResponse {
  return NextResponse.redirect(new URL(path, origin), 303);
}

function companyBankAccountsPath(companyId: string, params: URLSearchParams): string {
  return `/app/companies/${encodeURIComponent(companyId)}/bank-accounts?${params.toString()}`;
}

export async function GET(request: Request) {
  const origin = canonicalOrigin(request.url);
  if (!origin) {
    return NextResponse.json(
      { error: "Server AMBIAL_URL must be configured with HTTPS in production." },
      { status: 500 },
    );
  }

  const user = await getUser();
  if (!user) {
    return redirectTo(origin, "/app/login");
  }

  const url = new URL(request.url);
  const code = url.searchParams.get("code")?.trim() ?? "";
  const state = url.searchParams.get("state")?.trim() ?? "";
  const providerError = url.searchParams.get("error")?.trim() ?? "";

  if (providerError) {
    const aborted = state ? await abortBankOAuthState(user.id, "enable-banking", state) : null;
    if (!aborted) {
      return redirectTo(origin, "/app");
    }
    const codeKey =
      providerError.toLowerCase() === "access_denied" ? "cancelled" : "provider_error";
    const params = new URLSearchParams({ oauth_error: codeKey });
    return redirectTo(origin, companyBankAccountsPath(aborted.companyId, params));
  }

  if (!code || !state) {
    const aborted = state ? await abortBankOAuthState(user.id, "enable-banking", state) : null;
    if (!aborted) {
      return redirectTo(origin, "/app");
    }
    const params = new URLSearchParams({ oauth_error: "invalid_callback" });
    return redirectTo(origin, companyBankAccountsPath(aborted.companyId, params));
  }

  try {
    const result = await completeBankOAuthCallback(user.id, "enable-banking", { code, state });
    const base = `/app/companies/${result.companyId}`;
    revalidatePath(base);
    revalidatePath(`${base}/bank-accounts`);
    revalidatePath(`${base}/transactions`);
    revalidatePath(`${base}/reports`);
    revalidatePath(`${base}/reports/profit-and-loss`);
    revalidatePath(`${base}/reports/balance-sheet`);
    revalidatePath(`${base}/reports/vat-return`);
    revalidatePath(`${base}/reports/director-loans`);
    revalidatePath(`${base}/reports/bank-statements`);

    const params = new URLSearchParams({
      oauth_status: result.sync.status,
      oauth_mode: result.isReconnect ? "renewed" : "connected",
      imported: String(result.sync.importedCount),
      duplicates: String(result.sync.duplicateCount),
    });
    return redirectTo(origin, companyBankAccountsPath(result.companyId, params));
  } catch (error) {
    const companyId = error instanceof BankSyncError ? error.companyId : undefined;
    if (!companyId) {
      return redirectTo(origin, "/app");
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
    return redirectTo(origin, companyBankAccountsPath(companyId, params));
  }
}
