"use server";

import { revalidatePath } from "next/cache";
import { t } from "@/i18n";
import type { OpeningBalance, SaveOpeningBalanceInput } from "@/lib/opening-balances";
import {
  deleteOpeningBalance,
  OpeningBalanceError,
  saveOpeningBalance,
} from "@/server/opening-balances";
import { getUser } from "@/server/session";

function refreshOpeningPaths(companyId: string) {
  const base = `/app/companies/${companyId}`;
  revalidatePath(`${base}/settings`);
  revalidatePath(`${base}/reports`);
  revalidatePath(`${base}/reports/balance-sheet`);
  revalidatePath(`${base}/reports/director-loans`);
  revalidatePath(base);
}

export async function saveOpeningBalanceAction(
  companyId: string,
  input: SaveOpeningBalanceInput,
): Promise<{ data: OpeningBalance } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("company.sessionExpired") };
  try {
    const saved = await saveOpeningBalance(user.id, companyId, input);
    refreshOpeningPaths(companyId);
    return { data: saved };
  } catch (error) {
    return {
      error: error instanceof OpeningBalanceError ? error.message : t("company.openingSaveFailed"),
    };
  }
}

export async function deleteOpeningBalanceAction(
  companyId: string,
  id: string,
  expectedRevision: number,
): Promise<{ success: true; snapshotVersion: number } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("company.sessionExpired") };
  try {
    const result = await deleteOpeningBalance(user.id, companyId, id, expectedRevision);
    refreshOpeningPaths(companyId);
    return { success: true, snapshotVersion: result.snapshotVersion };
  } catch (error) {
    return {
      error: error instanceof OpeningBalanceError ? error.message : t("company.openingSaveFailed"),
    };
  }
}
