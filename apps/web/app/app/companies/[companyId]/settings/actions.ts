"use server";

import { t } from "@/i18n";

import { revalidatePath } from "next/cache";
import type { InvoiceActionResult } from "@/features/invoices/invoice-actions";
import { CategoryStoreError, saveCompanySettings } from "@/server/categories";
import type { CompanySettingsInput } from "@/lib/categories";
import { getUser } from "@/server/session";

export async function saveCompanySettingsAction(
  companyId: string,
  changes: CompanySettingsInput,
): Promise<InvoiceActionResult<CompanySettingsInput>> {
  const user = await getUser();
  if (!user) return { error: t("company.sessionExpired") };
  try {
    const saved = await saveCompanySettings(user.id, companyId, changes);
    const base = `/app/companies/${companyId}`;
    revalidatePath(`${base}/settings`);
    if (
      saved.businessProfile ||
      saved.vatSettings ||
      saved.reportingCurrency ||
      saved.financialYearEnd
    ) {
      revalidatePath(base, "layout");
    }
    if (saved.seller) revalidatePath(`${base}/invoices`);
    if (saved.categories) {
      revalidatePath(`${base}/transactions`);
      revalidatePath(`${base}/reports`);
    }
    return { data: saved };
  } catch (error) {
    if (error instanceof CategoryStoreError)
      return { error: error.message, conflict: error.code === "conflict" };
    return { error: t("company.settingsSaveFailed") };
  }
}
