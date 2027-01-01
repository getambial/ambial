import { t } from "@/i18n/server";
import "server-only";

import type { CountryPackRegistry } from "@ambial/core/country";
import type { Pool } from "pg";
import { companyReadOnly, companyWrite } from "../company-transaction";
import { categoryGroups, type CategoryList, type CompanySettingsInput } from "../../lib/categories";
import { InvoiceStoreError, persistSeller } from "../invoice-store";
import { isBusinessProfile } from "../../lib/business-profile";
import { getCompanyCapabilities, resolvePackEntity } from "../../lib/company-capabilities";
import { countryPackRegistry } from "../../lib/country-packs";
import { isAppCurrency } from "../../lib/currencies";
import { isValidFinancialYearEnd } from "../../lib/financial-year";
import { formatDate } from "../../lib/format";
import { isVatSettings } from "../../lib/vat";
import { reconcileSystemCategoriesForProfile } from "./seed";

import { StoreError } from "@/server/store-error";

export class CategoryStoreError extends StoreError {}

function validateCategories(categories: CategoryList) {
  if (
    !categories ||
    typeof categories !== "object" ||
    !Number.isSafeInteger(categories.revision) ||
    !Array.isArray(categories.items)
  )
    throw new CategoryStoreError("validation", t("server.categoryReloadRequired"));
  const ids = new Set<string>();
  const activeNames = new Set<string>();
  return categories.items.map((item) => {
    if (
      !item ||
      typeof item.id !== "string" ||
      ids.has(item.id) ||
      typeof item.name !== "string" ||
      !item.name.trim() ||
      item.name.trim().length > 120 ||
      typeof item.description !== "string" ||
      item.description.length > 1000 ||
      typeof item.group !== "string" ||
      !Object.hasOwn(categoryGroups, item.group) ||
      typeof item.archived !== "boolean"
    )
      throw new CategoryStoreError("validation", t("server.categoryDetailsInvalid"));
    const nameKey = item.name.trim().toLowerCase();
    if (!item.archived && activeNames.has(nameKey))
      throw new CategoryStoreError("validation", t("server.categoryNameDuplicate"));
    if (!item.archived) activeNames.add(nameKey);
    ids.add(item.id);
    return {
      id: item.id,
      name: item.name.trim(),
      description: item.description.trim(),
      group: item.group,
      archived: item.archived,
    };
  });
}

export function categoryStore(database: Pool, registry: CountryPackRegistry = countryPackRegistry) {
  const unavailable = () => new CategoryStoreError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new CategoryStoreError("validation", t("server.insufficientPermission"));
  const translateError = (error: unknown) => {
    if (error instanceof InvoiceStoreError)
      return new CategoryStoreError(error.code, error.message);
    if (error instanceof Error && "code" in error && error.code === "23505")
      return new CategoryStoreError("conflict", t("server.categorySaveConflict"));
    return error;
  };
  const readOnly = companyReadOnly(database, unavailable, translateError);
  const write = companyWrite(database, unavailable, forbidden, translateError);
  return {
    async loadCategories(userId: string, companyId: string): Promise<CategoryList> {
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<CategoryList>(
          `SELECT s.revision, jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'description',c.description,'group',c.group_key,'archived',c.archived) ORDER BY c.position,c.id) AS items
           FROM company_category_settings s JOIN company_expense_category c ON c.company_id = s.company_id
           WHERE s.company_id = $1 GROUP BY s.revision`,
          [companyId],
        );
        const list = result.rows[0];
        if (!list)
          throw new CategoryStoreError("not-found", t("server.companyCategoriesUnavailable"));
        return list;
      });
    },
    async saveCompanySettings(
      userId: string,
      companyId: string,
      input: CompanySettingsInput,
    ): Promise<CompanySettingsInput> {
      return write(userId, companyId, "settings.manage", async (client) => {
        const saved: CompanySettingsInput = {};
        // Always lock the parent `company` row first so concurrent settings mutations
        // (categories-only vs combined profile/VAT/categories saves) acquire locks in one order.
        await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
        let reconciledProfile: { countryCode: string; businessType: string } | null = null;
        if (input.businessProfile !== undefined) {
          if (!isBusinessProfile(input.businessProfile, registry))
            throw new CategoryStoreError("validation", t("server.businessProfileUnsupported"));
          const currentProfile = await client.query<{
            country_code: string | null;
            business_type: string | null;
            vat_registered: boolean;
          }>("SELECT country_code, business_type, vat_registered FROM company WHERE id = $1", [
            companyId,
          ]);
          const previousRow = currentProfile.rows[0];
          const previousProfile =
            previousRow?.country_code && previousRow.business_type
              ? {
                  countryCode: previousRow.country_code,
                  businessType: previousRow.business_type,
                }
              : null;
          const profileChanged =
            !previousProfile ||
            previousProfile.countryCode !== input.businessProfile.countryCode ||
            previousProfile.businessType !== input.businessProfile.businessType;
          if (profileChanged) {
            const nextResolved = resolvePackEntity(input.businessProfile, registry);
            const nextEntity = nextResolved?.entity ?? null;
            const nextPack = nextResolved?.pack ?? null;
            // Enforce destination capability compatibility on both initial confirmation
            // (including legacy unconfirmed companies) and profile switches.
            if (!nextEntity?.capabilities.directorLoan) {
              const loanRecords = await client.query<{ has_records: boolean }>(
                `SELECT (
                  EXISTS (SELECT 1 FROM active_director_loan_advance WHERE company_id = $1)
                  OR EXISTS (SELECT 1 FROM active_director_loan_repayment WHERE company_id = $1)
                  OR EXISTS (SELECT 1 FROM personal_expense p WHERE p.company_id = $1
                    AND NOT EXISTS (SELECT 1 FROM personal_expense_reversal r WHERE r.company_id = p.company_id AND r.expense_id = p.id))
                  OR EXISTS (SELECT 1 FROM company_opening_balance WHERE company_id = $1 AND account_kind = 'director-loan')
                ) AS has_records`,
                [companyId],
              );
              if (loanRecords.rows[0]?.has_records) {
                throw new CategoryStoreError("conflict", t("server.businessProfileSwitchConflict"));
              }
            }
            if (!nextEntity?.capabilities.dividends) {
              const dividendRecords = await client.query<{ has_records: boolean }>(
                `SELECT EXISTS (
                  SELECT 1 FROM active_statement_treatment
                  WHERE company_id = $1 AND kind = 'dividend'
                ) AS has_records`,
                [companyId],
              );
              if (dividendRecords.rows[0]?.has_records) {
                throw new CategoryStoreError("conflict", t("server.businessProfileSwitchConflict"));
              }
            }
            if (!nextEntity?.capabilities.ownerEquity) {
              const soleRecords = await client.query<{ has_records: boolean }>(
                `SELECT EXISTS (
                  SELECT 1 FROM active_statement_treatment
                  WHERE company_id = $1 AND kind IN ('owner-drawings', 'owner-capital')
                ) AS has_records`,
                [companyId],
              );
              if (soleRecords.rows[0]?.has_records) {
                throw new CategoryStoreError("conflict", t("server.businessProfileSwitchConflict"));
              }
            }
            const countryChanged =
              previousProfile !== null &&
              previousProfile.countryCode !== input.businessProfile.countryCode;
            const losesVatSupport = nextPack?.taxSystem !== "vat";
            const initialConfirmation = previousProfile === null;
            if (countryChanged || losesVatSupport || initialConfirmation) {
              if ((countryChanged || losesVatSupport) && previousRow?.vat_registered) {
                throw new CategoryStoreError("conflict", t("server.businessProfileSwitchConflict"));
              }
              const bookedVatRes = await client.query<{
                has_records: boolean;
                rate_ids: string[] | null;
              }>(
                `WITH vat_rows AS (
                  SELECT vat_rate_id AS rate_id
                  FROM statement_expense
                  WHERE company_id = $1 AND vat_rate_id IS NOT NULL
                  UNION ALL
                  SELECT vat_rate_id
                  FROM statement_expense_reversal
                  WHERE company_id = $1 AND vat_rate_id IS NOT NULL
                  UNION ALL
                  SELECT vat_rate_id
                  FROM personal_expense
                  WHERE company_id = $1 AND vat_rate_id IS NOT NULL
                  UNION ALL
                  SELECT tl.l->'tax'->>'rateId'
                  FROM invoice i
                  LEFT JOIN LATERAL (
                    SELECT l
                    FROM jsonb_array_elements(COALESCE(i.terms->'sections', '[]'::jsonb)) AS s,
                         jsonb_array_elements(COALESCE(s->'lines', '[]'::jsonb)) AS l
                    WHERE l ? 'tax'
                  ) tl ON true
                  WHERE i.company_id = $1
                    AND i.number IS NOT NULL
                    AND (i.tax_minor_units <> 0 OR tl.l IS NOT NULL)
                  UNION ALL
                  SELECT tl.l->'tax'->>'rateId'
                  FROM invoice_credit_note cn
                  LEFT JOIN LATERAL (
                    SELECT l
                    FROM jsonb_array_elements(COALESCE(cn.terms->'sections', '[]'::jsonb)) AS s,
                         jsonb_array_elements(COALESCE(s->'lines', '[]'::jsonb)) AS l
                    WHERE l ? 'tax'
                  ) tl ON true
                  WHERE cn.company_id = $1
                    AND (cn.tax_minor_units <> 0 OR tl.l IS NOT NULL)
                )
                SELECT
                  EXISTS (SELECT 1 FROM vat_rows) AS has_records,
                  ARRAY(SELECT DISTINCT rate_id FROM vat_rows WHERE rate_id IS NOT NULL) AS rate_ids`,
                [companyId],
              );
              const bookedVat = bookedVatRes.rows[0];
              if (bookedVat?.has_records) {
                if (countryChanged || losesVatSupport) {
                  throw new CategoryStoreError(
                    "conflict",
                    t("server.businessProfileSwitchConflict"),
                  );
                }
                // Initial confirmation with existing booked VAT history must target either the
                // legacy UK VAT filing jurisdiction or a pack whose schedule defines every booked rate.
                const rateIds = bookedVat.rate_ids ?? [];
                const nextModules = nextPack
                  ? registry.getModules(nextPack.countryCode, nextEntity?.id)
                  : [];
                const matchesDestinationPack =
                  nextModules.includes("gb:vat-return") ||
                  (rateIds.length > 0 &&
                    rateIds.every((id) => Boolean(nextPack?.taxSchedule.get(id))));
                if (!matchesDestinationPack) {
                  throw new CategoryStoreError(
                    "conflict",
                    t("server.businessProfileSwitchConflict"),
                  );
                }
              }
            }
          }
          await client.query(
            "UPDATE company SET country_code = $2, business_type = $3 WHERE id = $1",
            [companyId, input.businessProfile.countryCode, input.businessProfile.businessType],
          );
          saved.businessProfile = {
            countryCode: input.businessProfile.countryCode,
            businessType: input.businessProfile.businessType,
          };
          if (profileChanged) {
            reconciledProfile = saved.businessProfile;
          }
        }
        if (input.vatSettings !== undefined) {
          if (!isVatSettings(input.vatSettings)) {
            throw new CategoryStoreError("validation", t("server.vatSettingsInvalid"));
          }
          const normalizedVat = {
            registered: input.vatSettings.registered,
            effectiveFrom: input.vatSettings.registered ? input.vatSettings.effectiveFrom : null,
          };
          const companyRow = await client.query<{
            country_code: string | null;
            business_type: string | null;
            vat_registered: boolean;
            vat_effective_from: string | null;
            lock_date: string | null;
          }>(
            `SELECT country_code, business_type, vat_registered, vat_effective_from::text,
                    to_jsonb(c)->>'books_locked_through' AS lock_date
             FROM company c WHERE c.id = $1`,
            [companyId],
          );
          const current = companyRow.rows[0];
          const currentProfile =
            current?.country_code && current?.business_type
              ? { countryCode: current.country_code, businessType: current.business_type }
              : null;
          const vatCaps = getCompanyCapabilities({
            company: { businessProfile: currentProfile },
            registry,
          });
          if (normalizedVat.registered && !vatCaps.vat.supported) {
            throw new CategoryStoreError("validation", t("server.vatCountryRequired"));
          }
          const lockDate = current?.lock_date ?? null;
          if (lockDate && current) {
            const unchanged =
              current.vat_registered === normalizedVat.registered &&
              current.vat_effective_from === normalizedVat.effectiveFrom;
            if (!unchanged) {
              const prevAffectedLock =
                current.vat_registered &&
                (!current.vat_effective_from || current.vat_effective_from <= lockDate);
              const nextAffectsLock =
                normalizedVat.registered &&
                (!normalizedVat.effectiveFrom || normalizedVat.effectiveFrom <= lockDate);
              if (prevAffectedLock || nextAffectsLock) {
                throw new CategoryStoreError(
                  "conflict",
                  t("server.periodLockVatSettingsBlocked", { lockDate: formatDate(lockDate) }),
                );
              }
            }
          }
          await client.query(
            "UPDATE company SET vat_registered = $2, vat_effective_from = $3::date WHERE id = $1",
            [companyId, normalizedVat.registered, normalizedVat.effectiveFrom],
          );
          saved.vatSettings = normalizedVat;
        }
        if (input.reportingCurrency !== undefined) {
          if (!isAppCurrency(input.reportingCurrency)) {
            throw new CategoryStoreError("validation", t("server.reportingCurrencyInvalid"));
          }
          const companyRow = await client.query<{
            reporting_currency: string;
            lock_date: string | null;
          }>(
            `SELECT reporting_currency, to_jsonb(c)->>'books_locked_through' AS lock_date
             FROM company c WHERE c.id = $1`,
            [companyId],
          );
          const current = companyRow.rows[0];
          const lockDate = current?.lock_date ?? null;
          if (lockDate && current && current.reporting_currency !== input.reportingCurrency) {
            throw new CategoryStoreError(
              "conflict",
              t("server.periodLockReportingCurrencyBlocked", { lockDate: formatDate(lockDate) }),
            );
          }
          await client.query("UPDATE company SET reporting_currency = $2 WHERE id = $1", [
            companyId,
            input.reportingCurrency,
          ]);
          saved.reportingCurrency = input.reportingCurrency;
        }
        if (input.financialYearEnd !== undefined) {
          if (!isValidFinancialYearEnd(input.financialYearEnd)) {
            throw new CategoryStoreError("validation", t("server.financialYearEndInvalid"));
          }
          await client.query(
            "UPDATE company SET financial_year_end_month = $2, financial_year_end_day = $3 WHERE id = $1",
            [companyId, input.financialYearEnd.month, input.financialYearEnd.day],
          );
          saved.financialYearEnd = {
            month: input.financialYearEnd.month,
            day: input.financialYearEnd.day,
          };
        }
        if (input.categories !== undefined) {
          const items = validateCategories(input.categories);
          const settings = await client.query<{ revision: number }>(
            "SELECT revision FROM company_category_settings WHERE company_id = $1 FOR UPDATE",
            [companyId],
          );
          if (settings.rows[0]?.revision !== input.categories.revision)
            throw new CategoryStoreError("conflict", t("server.categoryRevisionConflict"));
          const current = await client.query<{ id: string }>(
            "SELECT id FROM company_expense_category WHERE company_id = $1",
            [companyId],
          );
          const existingIds = new Set(current.rows.map((row) => row.id));
          if (current.rows.some((row) => !items.some((item) => item.id === row.id)))
            throw new CategoryStoreError("validation", t("server.categoryArchiveRequired"));
          const newIds = items.filter((item) => !existingIds.has(item.id)).map((item) => item.id);
          if (
            newIds.some(
              (id) =>
                !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id),
            )
          )
            throw new CategoryStoreError("validation", t("server.categoryFormRequired"));
          const foreign = await client.query(
            "SELECT id FROM company_expense_category WHERE id = ANY($1::text[]) AND company_id <> $2 LIMIT 1",
            [newIds, companyId],
          );
          if (foreign.rowCount)
            throw new CategoryStoreError("validation", t("server.categoryFormRequired"));
          for (const [position, item] of items.entries()) {
            await client.query(
              `INSERT INTO company_expense_category(company_id,id,name,description,group_key,archived,position,is_custom) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
               ON CONFLICT(company_id,id) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,group_key=EXCLUDED.group_key,archived=EXCLUDED.archived,position=EXCLUDED.position`,
              [
                companyId,
                item.id,
                item.name,
                item.description,
                item.group,
                item.archived,
                position,
                !existingIds.has(item.id),
              ],
            );
          }
          const updated = await client.query<{ revision: number }>(
            "UPDATE company_category_settings SET revision = revision + 1 WHERE company_id = $1 RETURNING revision",
            [companyId],
          );
          const revision = updated.rows[0]?.revision;
          if (revision === undefined) throw new Error("Category save failed.");
          saved.categories = { revision, items };
        }
        if (reconciledProfile) {
          const reconciled = await reconcileSystemCategoriesForProfile(
            client,
            companyId,
            reconciledProfile,
            registry,
            { bumpRevision: saved.categories === undefined },
          );
          if (reconciled) {
            saved.categories = reconciled;
          }
        }
        if (input.seller !== undefined)
          saved.seller = await persistSeller(client, companyId, input.seller);
        return saved;
      });
    },
  };
}
