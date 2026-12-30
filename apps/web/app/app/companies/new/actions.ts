"use server";

import { redirect } from "next/navigation";
import { t } from "@/i18n";
import { isBusinessProfile } from "@/lib/business-profile";
import { isAppCurrency } from "@/lib/currencies";
import {
  defaultFinancialYearEnd,
  defaultReportingCurrency,
  isValidFinancialYearEnd,
} from "@/lib/financial-year";
import { createCompany } from "@/server/companies";
import { getUser } from "@/server/session";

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

  const rawCurrency = form.get("reportingCurrency");
  const reportingCurrency =
    rawCurrency === null || rawCurrency === ""
      ? defaultReportingCurrency(businessProfile)
      : rawCurrency;
  if (!isAppCurrency(reportingCurrency)) {
    return { error: t("company.accountingPeriodInvalid") };
  }

  const rawMonth = form.get("financialYearEndMonth");
  const rawDay = form.get("financialYearEndDay");
  const financialYearEnd =
    rawMonth === null && rawDay === null
      ? defaultFinancialYearEnd(businessProfile)
      : { month: Number(rawMonth), day: Number(rawDay) };
  if (!isValidFinancialYearEnd(financialYearEnd)) {
    return { error: t("company.accountingPeriodInvalid") };
  }

  let companyId: string;
  try {
    const company = await createCompany(user.id, name, businessProfile, {
      reportingCurrency,
      financialYearEnd,
    });
    companyId = company.id;
  } catch {
    return { error: t("company.companyCreateFailed") };
  }
  redirect(`/app/companies/${companyId}`);
}
