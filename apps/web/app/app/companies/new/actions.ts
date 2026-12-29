"use server";

import { t } from "@/i18n";

import { redirect } from "next/navigation";

import { createCompany } from "@/server/companies";
import { getUser } from "@/server/session";
import { isBusinessProfile } from "@/lib/business-profile";

export type CreateCompanyState = { error: string };

export async function createCompanyAction(
  _previousState: CreateCompanyState,
  form: FormData,
): Promise<CreateCompanyState> {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const rawName = form.get("name");
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (!name || name.length > 120) {
    return { error: t("company.companyNameInvalid") };
  }
  const businessProfile = {
    countryCode: form.get("countryCode"),
    businessType: form.get("businessType"),
  };
  if (!isBusinessProfile(businessProfile)) return { error: t("company.companyProfileInvalid") };
  let companyId: string;
  try {
    const company = await createCompany(user.id, name, businessProfile);
    companyId = company.id;
  } catch {
    return { error: t("company.companyCreateFailed") };
  }
  redirect(`/app/companies/${companyId}`);
}
