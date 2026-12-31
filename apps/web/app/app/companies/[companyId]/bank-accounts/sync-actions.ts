"use server";

import { revalidatePath } from "next/cache";
import { t } from "@/i18n";
import type {
  BankConnectionView,
  BankConnectorId,
  BankSyncResultView,
  ConnectTokenFeedInput,
  OAuthInstitutionView,
  StartOAuthFeedInput,
} from "@/lib/bank-sync";
import {
  BankSyncCryptoError,
  BankSyncError,
  connectBankTokenFeed,
  disconnectBankConnection,
  listBankOAuthInstitutions,
  reconnectBankTokenFeed,
  startBankOAuthConnection,
  startBankOAuthReconnect,
  syncBankConnection,
  toggleBankAccountSync,
} from "@/server/bank-sync";
import { getUser } from "@/server/session";

export type BankSyncActionResult<T> = { data: T } | { error: string };

function revalidateBankPaths(companyId: string) {
  const base = `/app/companies/${companyId}`;
  revalidatePath(base);
  revalidatePath(`${base}/bank-accounts`);
  revalidatePath(`${base}/transactions`);
  revalidatePath(`${base}/reports`);
  revalidatePath(`${base}/reports/profit-and-loss`);
  revalidatePath(`${base}/reports/balance-sheet`);
  revalidatePath(`${base}/reports/vat-return`);
  revalidatePath(`${base}/reports/director-loans`);
  revalidatePath(`${base}/reports/bank-statements`);
}

function handleError(error: unknown): { error: string } {
  if (error instanceof BankSyncError || error instanceof BankSyncCryptoError) {
    return { error: error.message };
  }
  return { error: t("banking.feedActionFailed") };
}

export async function listOAuthInstitutionsAction(
  companyId: string,
  connectorId: BankConnectorId,
  countryCode: string,
): Promise<BankSyncActionResult<OAuthInstitutionView[]>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const data = await listBankOAuthInstitutions(user.id, companyId, connectorId, countryCode);
    return { data };
  } catch (error) {
    return handleError(error);
  }
}

export async function startOAuthFeedAction(
  companyId: string,
  input: StartOAuthFeedInput,
): Promise<BankSyncActionResult<{ authUrl: string }>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const data = await startBankOAuthConnection(user.id, companyId, input);
    return { data };
  } catch (error) {
    return handleError(error);
  }
}

export async function startOAuthReconnectAction(
  companyId: string,
  connectionId: string,
): Promise<BankSyncActionResult<{ authUrl: string }>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const data = await startBankOAuthReconnect(user.id, companyId, connectionId);
    return { data };
  } catch (error) {
    return handleError(error);
  }
}

export async function connectTokenFeedAction(
  companyId: string,
  input: ConnectTokenFeedInput,
): Promise<
  BankSyncActionResult<{ connection: BankConnectionView; initialSync: BankSyncResultView }>
> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const data = await connectBankTokenFeed(user.id, companyId, input);
    revalidateBankPaths(companyId);
    return { data };
  } catch (error) {
    return handleError(error);
  }
}

export async function reconnectTokenFeedAction(
  companyId: string,
  connectionId: string,
  token: string,
): Promise<BankSyncActionResult<{ connection: BankConnectionView; sync: BankSyncResultView }>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const data = await reconnectBankTokenFeed(user.id, companyId, connectionId, token);
    revalidateBankPaths(companyId);
    return { data };
  } catch (error) {
    return handleError(error);
  }
}

export async function syncBankConnectionAction(
  companyId: string,
  connectionId: string,
): Promise<BankSyncActionResult<BankSyncResultView>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const data = await syncBankConnection(user.id, companyId, connectionId);
    revalidateBankPaths(companyId);
    return { data };
  } catch (error) {
    return handleError(error);
  }
}

export async function toggleBankAccountSyncAction(
  companyId: string,
  connectionId: string,
  accountId: string,
  enabled: boolean,
): Promise<BankSyncActionResult<{ ok: true }>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    await toggleBankAccountSync(user.id, companyId, connectionId, accountId, enabled);
    revalidatePath(`/app/companies/${companyId}/bank-accounts`);
    return { data: { ok: true } };
  } catch (error) {
    return handleError(error);
  }
}

export async function disconnectBankConnectionAction(
  companyId: string,
  connectionId: string,
): Promise<BankSyncActionResult<{ ok: true }>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    await disconnectBankConnection(user.id, companyId, connectionId);
    revalidateBankPaths(companyId);
    return { data: { ok: true } };
  } catch (error) {
    return handleError(error);
  }
}
