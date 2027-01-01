import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { BankAccountsScreen } from "@/features/bank-accounts/bank-accounts-screen";
import type { FeedNotice } from "@/features/bank-accounts/connected-feeds";
import { t } from "@/i18n";
import { BankSyncError, listAvailableConnectors, listBankConnections } from "@/server/bank-sync";
import { listWallets, StatementImportError } from "@/server/imports/statements";
import { getUser } from "@/server/session";

export const metadata: Metadata = { title: t("app.bankAccountsTitle") };

function firstParam(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

function parseNonNegativeInt(raw: string): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function resolveOAuthNotice(
  params: Record<string, string | string[] | undefined>,
): FeedNotice | null {
  const oauthError = firstParam(params.oauth_error);
  if (oauthError) {
    switch (oauthError) {
      case "cancelled":
        return { tone: "warning", text: t("banking.oauthErrorCancelled") };
      case "provider_error":
        return { tone: "danger", text: t("banking.oauthErrorProvider") };
      case "account_mismatch":
        return { tone: "danger", text: t("banking.oauthErrorAccountMismatch") };
      case "auth_failed":
        return { tone: "danger", text: t("banking.oauthErrorAuthFailed") };
      case "insufficient_permission":
        return { tone: "danger", text: t("banking.oauthErrorInsufficientPermission") };
      case "unsupported_accounts":
        return { tone: "warning", text: t("banking.oauthErrorUnsupportedAccounts") };
      case "config_error":
        return { tone: "danger", text: t("banking.oauthErrorConfig") };
      case "invalid_callback":
        return { tone: "danger", text: t("banking.oauthErrorInvalid") };
      default:
        return { tone: "danger", text: t("banking.oauthErrorUnexpected") };
    }
  }

  const oauthStatus = firstParam(params.oauth_status);
  if (oauthStatus === "succeeded" || oauthStatus === "partial" || oauthStatus === "failed") {
    const imported = parseNonNegativeInt(firstParam(params.imported));
    const duplicates = parseNonNegativeInt(firstParam(params.duplicates));
    const renewed = firstParam(params.oauth_mode) === "renewed";
    if (oauthStatus === "failed") {
      return {
        tone: "warning",
        text: renewed ? t("banking.oauthRenewedSyncFailed") : t("banking.oauthConnectedSyncFailed"),
      };
    }
    if (oauthStatus === "partial") {
      return {
        tone: "warning",
        text: renewed
          ? t("banking.oauthRenewedPartial", { imported, duplicates })
          : t("banking.oauthConnectedPartial", { imported, duplicates }),
      };
    }
    return {
      tone: "success",
      text: renewed
        ? t("banking.oauthRenewedSuccess", { imported, duplicates })
        : t("banking.connectFeedSuccess", { imported, duplicates }),
    };
  }
  return null;
}

export default async function BankAccountsPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const { companyId } = await params;
  const [wallets, connections] = await Promise.all([
    listWallets(user.id, companyId),
    listBankConnections(user.id, companyId),
  ]).catch((error: unknown) => {
    if (
      (error instanceof StatementImportError || error instanceof BankSyncError) &&
      error.code === "not-found"
    ) {
      notFound();
    }
    throw error;
  });
  const connectors = listAvailableConnectors();
  const schedulerDisabled = process.env.AMBIAL_DISABLE_BANK_SYNC_SCHEDULER === "true";
  const resolvedSearch = await searchParams;
  const wallet = resolvedSearch.wallet;
  const initialNotice = resolveOAuthNotice(resolvedSearch);
  const nowIso = new Date().toISOString();
  return (
    <BankAccountsScreen
      companyId={companyId}
      wallets={wallets}
      connections={connections}
      connectors={connectors}
      schedulerDisabled={schedulerDisabled}
      initialNotice={initialNotice}
      nowIso={nowIso}
      selectedWalletKey={typeof wallet === "string" ? wallet : undefined}
    />
  );
}
