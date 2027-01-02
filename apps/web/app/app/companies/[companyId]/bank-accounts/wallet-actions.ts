"use server";

import { revalidatePath } from "next/cache";
import { t } from "@/i18n";
import type { CompanyWallet, LinkWalletSourceInput } from "@/lib/wallets";
import { getUser } from "@/server/session";
import { linkCompanyWalletSource, renameCompanyWallet, WalletStoreError } from "@/server/wallets";

export type WalletActionResult<T> = { data: T } | { error: string };

function revalidateWalletPaths(companyId: string) {
  const base = `/app/companies/${companyId}`;
  revalidatePath(base);
  revalidatePath(`${base}/bank-accounts`);
  revalidatePath(`${base}/transactions`);
  revalidatePath(`${base}/settings`);
  revalidatePath(`${base}/reports`);
  revalidatePath(`${base}/reports/profit-and-loss`);
  revalidatePath(`${base}/reports/balance-sheet`);
  revalidatePath(`${base}/reports/vat-return`);
  revalidatePath(`${base}/reports/director-loans`);
  revalidatePath(`${base}/reports/bank-statements`);
}

function handleError(error: unknown): { error: string } {
  if (error instanceof WalletStoreError) {
    return { error: error.message };
  }
  return { error: t("banking.feedActionFailed") };
}

export async function renameWalletAction(
  companyId: string,
  walletId: string,
  name: string,
): Promise<WalletActionResult<CompanyWallet>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const data = await renameCompanyWallet(user.id, companyId, walletId, name);
    revalidateWalletPaths(companyId);
    return { data };
  } catch (error) {
    return handleError(error);
  }
}

export async function linkWalletSourceAction(
  companyId: string,
  input: LinkWalletSourceInput,
): Promise<WalletActionResult<CompanyWallet>> {
  const user = await getUser();
  if (!user) return { error: t("banking.yourSessionHasEndedSignInAgainBefore") };
  try {
    const data = await linkCompanyWalletSource(user.id, companyId, input);
    revalidateWalletPaths(companyId);
    return { data };
  } catch (error) {
    return handleError(error);
  }
}
