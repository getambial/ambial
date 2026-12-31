import "server-only";

import type { CountryPackRegistry } from "@ambial/core/country";
import type { PoolClient } from "pg";
import type { BusinessProfile } from "../../lib/business-profile";
import type { CategoryList } from "../../lib/categories";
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

const ALL_SYSTEM_TEMPLATES: readonly (readonly SeedCategoryTemplate[])[] = Object.freeze([
  UK_SOLE_TRADER_CATEGORIES,
  UK_LTD_CATEGORIES,
  UNIVERSAL_CATEGORIES,
  UNIVERSAL_OWNER_EQUITY_CATEGORIES,
]);

function isUntouchedSystemCategory(row: {
  id: string;
  name: string;
  description: string;
  group_key: string;
  archived: boolean;
  is_custom: boolean;
}): boolean {
  if (row.is_custom || row.archived) return false;
  return ALL_SYSTEM_TEMPLATES.some((list) =>
    list.some(
      (tpl) =>
        tpl.id === row.id &&
        tpl.name === row.name &&
        tpl.description === row.description &&
        tpl.groupKey === row.group_key,
    ),
  );
}

/**
 * Resolves default expense categories for a company's country pack and entity type.
 * Unconfirmed companies start with neutral universal defaults; country-specific templates
 * (such as UK SA103 sole trader or UK Ltd) apply once a matching profile is confirmed.
 */
export function defaultCategoriesForProfile(
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): readonly SeedCategoryTemplate[] {
  if (!profile) return UNIVERSAL_CATEGORIES;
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

/**
 * Reconciles untouched system categories inside the caller's transaction after confirming or
 * changing a company's business profile. Customisations, archived categories, and any category
 * referenced by historical expenses, treatments, category changes, or bank rules are preserved.
 * Returns the updated `CategoryList` (with incremented revision) when any category changed, or
 * `null` when no changes were needed.
 */
export async function reconcileSystemCategoriesForProfile(
  client: PoolClient,
  companyId: string,
  nextProfile: BusinessProfile,
  registry: CountryPackRegistry = countryPackRegistry,
  options: { bumpRevision?: boolean } = {},
): Promise<CategoryList | null> {
  await client.query(
    "INSERT INTO company_category_settings(company_id) VALUES ($1) ON CONFLICT DO NOTHING",
    [companyId],
  );
  await client.query(
    "SELECT revision FROM company_category_settings WHERE company_id = $1 FOR UPDATE",
    [companyId],
  );
  const existingRes = await client.query<{
    id: string;
    name: string;
    description: string;
    group_key: string;
    archived: boolean;
    is_custom: boolean;
    position: number;
  }>(
    `SELECT id, name, description, group_key, archived, is_custom, position
     FROM company_expense_category
     WHERE company_id = $1
     ORDER BY position, id`,
    [companyId],
  );

  const templates = defaultCategoriesForProfile(nextProfile, registry);
  const templateById = new Map(templates.map((item) => [item.id, item]));
  const existingById = new Map(existingRes.rows.map((row) => [row.id, row]));

  // Track active lowercase names of categories that will not be overwritten so renamed or
  // newly inserted system defaults never collide with user-customised active categories.
  const lockedActiveNames = new Set<string>();
  for (const row of existingRes.rows) {
    if (row.archived) continue;
    if (!isUntouchedSystemCategory(row)) {
      lockedActiveNames.add(row.name.trim().toLowerCase());
    }
  }

  let changed = false;

  // 1. Remove untouched, unreferenced obsolete system categories (e.g. `payroll` when confirming
  //    a sole-trader profile) so new sole traders start with clean defaults.
  for (const row of existingRes.rows) {
    if (templateById.has(row.id) || !isUntouchedSystemCategory(row)) continue;
    const refCheck = await client.query<{ referenced: boolean }>(
      `SELECT (
         EXISTS (SELECT 1 FROM statement_expense WHERE company_id = $1 AND category = $2)
         OR EXISTS (SELECT 1 FROM personal_expense WHERE company_id = $1 AND category = $2)
         OR EXISTS (SELECT 1 FROM statement_expense_category_change WHERE company_id = $1 AND (from_category = $2 OR to_category = $2))
         OR EXISTS (SELECT 1 FROM statement_expense_reversal WHERE company_id = $1 AND previous_category = $2)
         OR EXISTS (SELECT 1 FROM statement_treatment WHERE company_id = $1 AND category = $2)
         OR EXISTS (SELECT 1 FROM bank_rule WHERE company_id = $1 AND category_id = $2)
       ) AS referenced`,
      [companyId, row.id],
    );
    if (!refCheck.rows[0]?.referenced) {
      await client.query("DELETE FROM company_expense_category WHERE company_id = $1 AND id = $2", [
        companyId,
        row.id,
      ]);
      existingById.delete(row.id);
      changed = true;
    } else {
      lockedActiveNames.add(row.name.trim().toLowerCase());
    }
  }

  // 2. Update untouched existing system categories and insert missing template defaults.
  let nextPosition = existingRes.rows.reduce((max, row) => Math.max(max, row.position), -1) + 1;

  for (const tpl of templates) {
    const existing = existingById.get(tpl.id);
    const desiredNameKey = tpl.name.trim().toLowerCase();
    if (existing) {
      if (!isUntouchedSystemCategory(existing)) continue;
      if (
        existing.name === tpl.name &&
        existing.description === tpl.description &&
        existing.group_key === tpl.groupKey
      ) {
        lockedActiveNames.add(desiredNameKey);
        continue;
      }
      if (lockedActiveNames.has(desiredNameKey)) {
        lockedActiveNames.add(existing.name.trim().toLowerCase());
        continue;
      }
      await client.query(
        `UPDATE company_expense_category
         SET name = $3, description = $4, group_key = $5
         WHERE company_id = $1 AND id = $2`,
        [companyId, tpl.id, tpl.name, tpl.description, tpl.groupKey],
      );
      lockedActiveNames.add(desiredNameKey);
      changed = true;
    } else {
      if (lockedActiveNames.has(desiredNameKey)) continue;
      await client.query(
        `INSERT INTO company_expense_category (company_id, id, name, description, group_key, position, is_custom)
         VALUES ($1, $2, $3, $4, $5, $6, false)`,
        [companyId, tpl.id, tpl.name, tpl.description, tpl.groupKey, nextPosition],
      );
      nextPosition += 1;
      lockedActiveNames.add(desiredNameKey);
      changed = true;
    }
  }

  if (!changed) return null;

  if (options.bumpRevision !== false) {
    const updated = await client.query<{ revision: number }>(
      "UPDATE company_category_settings SET revision = revision + 1 WHERE company_id = $1 RETURNING revision",
      [companyId],
    );
    if (updated.rows[0]?.revision === undefined) {
      throw new Error("Category reconciliation failed.");
    }
  }

  const listResult = await client.query<CategoryList>(
    `SELECT s.revision,
       jsonb_agg(
         jsonb_build_object(
           'id', c.id, 'name', c.name, 'description', c.description,
           'group', c.group_key, 'archived', c.archived
         ) ORDER BY c.position, c.id
       ) AS items
     FROM company_category_settings s
     JOIN company_expense_category c ON c.company_id = s.company_id
     WHERE s.company_id = $1
     GROUP BY s.revision`,
    [companyId],
  );
  return listResult.rows[0] ?? null;
}
