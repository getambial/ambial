import type { BillingParty } from "@ambial/core/invoices";
import { t } from "@/i18n";
import type { BusinessProfile } from "./business-profile";
import type { AppCurrency } from "./currencies";
import type { FinancialYearEnd } from "./financial-year";
import type { VatSettings } from "./vat";

export const categoryGroups = {
  materials: t("controls.categoryMaterials"),
  office: t("controls.categoryOffice"),
  premises: t("controls.categoryPremises"),
  travel: t("controls.categoryTravel"),
  marketing: t("controls.categoryMarketing"),
  "professional-services": t("controls.categoryProfessionalServices"),
  insurance: t("controls.categoryInsurance"),
  "bank-fees": t("controls.categoryBankFees"),
  subscriptions: t("controls.categorySubscriptions"),
  repairs: t("controls.categoryRepairs"),
  payroll: t("controls.categoryPayroll"),
  other: t("controls.categoryOther"),
} as const;

export type CompanyExpenseCategory = {
  id: string;
  name: string;
  description: string;
  group: string;
  archived: boolean;
};

export type CategoryList = {
  revision: number;
  items: CompanyExpenseCategory[];
};

export type CompanySettingsInput = {
  seller?: BillingParty;
  categories?: CategoryList;
  businessProfile?: BusinessProfile;
  vatSettings?: VatSettings;
  reportingCurrency?: AppCurrency;
  financialYearEnd?: FinancialYearEnd;
};
