"use server";

import { revalidatePath } from "next/cache";
import { t } from "@/i18n";
import type {
  PeriodLockReadiness,
  PeriodLockSummary,
  UpdateLockDateInput,
} from "@/lib/period-locks";
import {
  loadPeriodLockReadiness,
  PeriodLockError,
  updatePeriodLockDate,
} from "@/server/period-locks";
import { getUser } from "@/server/session";

export type PeriodLockActionResult<T> = { data: T } | { error: string };

export async function loadPeriodLockReadinessAction(
  companyId: string,
  throughDate: string,
): Promise<PeriodLockActionResult<PeriodLockReadiness>> {
  const user = await getUser();
  if (!user) return { error: t("company.sessionExpired") };
  try {
    return { data: await loadPeriodLockReadiness(user.id, companyId, throughDate) };
  } catch (error) {
    if (error instanceof PeriodLockError) return { error: error.message };
    return { error: t("company.lockDateReadinessFailed") };
  }
}

export async function updatePeriodLockAction(
  companyId: string,
  input: UpdateLockDateInput,
): Promise<PeriodLockActionResult<PeriodLockSummary>> {
  const user = await getUser();
  if (!user) return { error: t("company.sessionExpired") };
  try {
    const data = await updatePeriodLockDate(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}`, "layout");
    return { data };
  } catch (error) {
    if (error instanceof PeriodLockError) return { error: error.message };
    return { error: t("company.lockDateUpdateFailed") };
  }
}
