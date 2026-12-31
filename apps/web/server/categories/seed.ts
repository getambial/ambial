import "server-only";

import type { CountryPackRegistry } from "@ambial/core/country";
import type { PoolClient } from "pg";
import type { BusinessProfile } from "../../lib/business-profile";
import { countryPackRegistry } from "../../lib/country-packs";

export type SeedCategoryTemplate = Readonly<{
  id: string;
  name: string;
  description: string;
  groupKey: string;
}>;

const UK_SOLE_TRADER_CATEGORIES: readonly SeedCategoryTemplate[] = Object.freeze([
  {
    id: "materials",
    name: "Cost of goods bought for resale",
    description: "Stock, raw materials and direct costs of goods sold (SA103).",
    groupKey: "materials",
  },
  {
    id: "office",
    name: "Office, phone & internet",
    description: "Stationery, software, phone, broadband and postage (SA103).",
    groupKey: "office",
  },
  {
    id: "premises",
    name: "Premises, rent & utilities",
    description: "Business rent, rates, power and heating costs (SA103).",
    groupKey: "premises",
  },
  {
    id: "travel",
    name: "Car, van & travel",
    description: "Business mileage, rail, flights and accommodation (SA103).",
    groupKey: "travel",
  },
  {
    id: "marketing",
    name: "Advertising & marketing",
    description: "Advertising, website promotion and business marketing (SA103).",
    groupKey: "marketing",
  },
  {
    id: "professional-services",
    name: "Accountancy, legal & professional fees",
    description: "Accountant, solicitor and professional adviser fees (SA103).",
    groupKey: "professional-services",
  },
  {
    id: "insurance",
    name: "Insurance",
    description: "Public liability, professional indemnity and business insurance.",
    groupKey: "insurance",
  },
  {
    id: "bank-fees",
    name: "Bank & payment fees",
    description: "Business bank charges and card processing fees (SA103).",
    groupKey: "bank-fees",
  },
  {
    id: "subscriptions",
    name: "Software & subscriptions",
    description: "Cloud hosting, SaaS tools and trade subscriptions.",
    groupKey: "subscriptions",
  },
  {
    id: "repairs",
    name: "Repairs & maintenance",
    description: "Repairs and maintenance of business equipment and premises (SA103).",
    groupKey: "repairs",
  },
  {
    id: "other",
    name: "Other allowable expenses",
    description: "Other allowable business expenses for Self Assessment (SA103).",
    groupKey: "other",
  },
]);

const UK_LTD_CATEGORIES: readonly SeedCategoryTemplate[] = Object.freeze([
  {
    id: "materials",
    name: "Materials & supplies",
    description: "Materials and supplies used by your business.",
    groupKey: "materials",
  },
  {
    id: "office",
    name: "Office & communications",
    description: "Office supplies, phone and internet costs.",
    groupKey: "office",
  },
  {
    id: "premises",
    name: "Premises & utilities",
    description: "Rent, utilities and other business premises costs.",
    groupKey: "premises",
  },
  {
    id: "travel",
    name: "Travel",
    description: "Business transport, accommodation and travel costs.",
    groupKey: "travel",
  },
  {
    id: "marketing",
    name: "Marketing & advertising",
    description: "Advertising and promoting your business.",
    groupKey: "marketing",
  },
  {
    id: "professional-services",
    name: "Professional fees",
    description: "Legal, accounting and other professional services.",
    groupKey: "professional-services",
  },
  {
    id: "insurance",
    name: "Insurance",
    description: "Insurance for your business.",
    groupKey: "insurance",
  },
  {
    id: "bank-fees",
    name: "Bank & payment fees",
    description: "Bank charges and payment processing fees.",
    groupKey: "bank-fees",
  },
  {
    id: "subscriptions",
    name: "Subscriptions",
    description: "Software and other recurring subscriptions.",
    groupKey: "subscriptions",
  },
  {
    id: "repairs",
    name: "Repairs & maintenance",
    description: "Maintaining and repairing business equipment.",
    groupKey: "repairs",
  },
  {
    id: "payroll",
    name: "Director salary & payroll",
    description: "Director salary, wages and employer payroll costs.",
    groupKey: "payroll",
  },
  {
    id: "other",
    name: "Other",
    description: "Business expenses that need another category.",
    groupKey: "other",
  },
]);

const UNIVERSAL_CATEGORIES: readonly SeedCategoryTemplate[] = Object.freeze([
  ...UK_LTD_CATEGORIES.filter((item) => item.id !== "payroll" && item.id !== "other"),
  {
    id: "payroll",
    name: "Salaries & payroll",
    description: "Staff wages, salaries and employer payroll costs.",
    groupKey: "payroll",
  },
  {
    id: "other",
    name: "Other",
    description: "Business expenses that need another category.",
    groupKey: "other",
  },
]);

const UNIVERSAL_OWNER_EQUITY_CATEGORIES: readonly SeedCategoryTemplate[] = Object.freeze(
  UNIVERSAL_CATEGORIES.filter((item) => item.id !== "payroll"),
);

/**
 * Resolves default expense categories for a company's country pack and entity type.
 * Country-specific templates (such as UK SA103 sole trader or UK Ltd) are keyed by
 * canonical `(countryCode, entityId)`; other registered countries derive defaults
 * from their entity capabilities without falling back to UK-only terminology.
 */
export function defaultCategoriesForProfile(
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): readonly SeedCategoryTemplate[] {
  if (!profile) return UK_LTD_CATEGORIES;
  const countryCode = profile.countryCode.trim().toUpperCase();
  if (countryCode === "GB" && profile.businessType === "uk-sole-trader") {
    return UK_SOLE_TRADER_CATEGORIES;
  }
  if (countryCode === "GB" && profile.businessType === "uk-ltd") {
    return UK_LTD_CATEGORIES;
  }
  const entity = registry
    .get(countryCode)
    ?.entityTypes.find((item) => item.id === profile.businessType);
  if (entity?.capabilities.ownerEquity && !entity.capabilities.directorLoan) {
    return UNIVERSAL_OWNER_EQUITY_CATEGORIES;
  }
  return UNIVERSAL_CATEGORIES;
}

/**
 * Seeds `company_category_settings` and default `company_expense_category` rows inside
 * the caller's database transaction. Idempotent via `ON CONFLICT DO NOTHING`.
 */
export async function seedCompanyCategories(
  client: PoolClient,
  companyId: string,
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): Promise<void> {
  const templates = defaultCategoriesForProfile(profile, registry);
  await client.query(
    "INSERT INTO company_category_settings(company_id) VALUES ($1) ON CONFLICT DO NOTHING",
    [companyId],
  );
  const ids = templates.map((item) => item.id);
  const names = templates.map((item) => item.name);
  const descriptions = templates.map((item) => item.description);
  const groupKeys = templates.map((item) => item.groupKey);
  const positions = templates.map((_, index) => index);
  await client.query(
    `INSERT INTO company_expense_category(company_id, id, name, description, group_key, position)
     SELECT $1, u.id, u.name, u.description, u.group_key, u.position
     FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::integer[])
       AS u(id, name, description, group_key, position)
     ON CONFLICT (company_id, id) DO NOTHING`,
    [companyId, ids, names, descriptions, groupKeys, positions],
  );
}
