"use server";

import { revalidatePath } from "next/cache";
import { t } from "@/i18n";
import type {
  BankConnectionView,
  BankSyncResultView,
  ConnectTokenFeedInput,
} from "@/lib/bank-sync";
import {
  BankSyncCryptoError,
  BankSyncError,
  connectBankTokenFeed,
  disconnectBankConnection,
  reconnectBankTokenFeed,
  syncBankConnection,
  toggleBankAccountSync,
} from "@/server/bank-sync";
import { getUser } from "@/server/session";

export type BankSyncActionResult<T> = { data: T } | { error: string };

function revalidateBankPaths(companyId: string) {
  const base = `/app/companies/${companyId}`;
  revalidatePath(`${base}/bank-accounts`);
  revalidatePath(`${base}/transactions`);
  revalidatePath(`${base}/reports`);
}

function handleError(error: unknown): { error: string } {
  if (error instanceof BankSyncError || error instanceof BankSyncCryptoError) {
    return { error: error.message };
  }
  return { error: t("banking.feedActionFailed") };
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
