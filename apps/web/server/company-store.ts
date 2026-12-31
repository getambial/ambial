import "server-only";

import { randomUUID } from "node:crypto";
import type { CountryPackRegistry } from "@ambial/core/country";
import type { Pool } from "pg";
import { t } from "@/i18n/server";
import { type BusinessProfile, isBusinessProfile } from "../lib/business-profile";
import { type CompanyRole, parsePersistedCompanyRole } from "../lib/company-capabilities";
import { countryPackRegistry } from "../lib/country-packs";
import { type AppCurrency, isAppCurrency } from "../lib/currencies";
import {
  defaultFinancialYearEnd,
  defaultReportingCurrency,
  type FinancialYearEnd,
  isValidFinancialYearEnd,
} from "../lib/financial-year";
import type { VatSettings } from "../lib/vat";
import { seedCompanyCategories } from "./categories/seed";
import { seedInitialCompanyParty } from "./parties/store";

export type Company = {
  id: string;
  name: string;
  businessProfile: BusinessProfile | null;
  vatSettings: VatSettings;
  lockDate: string | null;
  reportingCurrency: AppCurrency;
  financialYearEnd: FinancialYearEnd;
  role?: CompanyRole;
};

export type CreateCompanyOptions = {
  reportingCurrency?: AppCurrency;
  financialYearEnd?: FinancialYearEnd;
};

const companyFields = `c.id, c.name, CASE WHEN c.country_code IS NULL THEN NULL
  ELSE jsonb_build_object('countryCode', c.country_code, 'businessType', c.business_type)
  END AS "businessProfile",
  jsonb_build_object('registered', c.vat_registered, 'effectiveFrom', c.vat_effective_from::text) AS "vatSettings",
  c.books_locked_through::text AS "lockDate",
  c.reporting_currency AS "reportingCurrency",
  jsonb_build_object('month', c.financial_year_end_month, 'day', c.financial_year_end_day) AS "financialYearEnd",
  m.role AS "role"`;

function mapCompanyRow(row: Omit<Company, "role"> & { role?: string }): Company {
  const { role, ...rest } = row;
  return role === undefined ? rest : { ...rest, role: parsePersistedCompanyRole(role) };
}

export function companyStore(database: Pool, registry: CountryPackRegistry = countryPackRegistry) {
  return {
    async listCompanies(userId: string): Promise<Company[]> {
      const { rows } = await database.query<Omit<Company, "role"> & { role: string }>(
        `SELECT ${companyFields} FROM company c
         JOIN company_member m ON m.company_id = c.id
         WHERE m.user_id = $1 ORDER BY c.created_at, c.id`,
        [userId],
      );
      return rows.map(mapCompanyRow);
    },
    async getCompany(userId: string, companyId: string): Promise<Company | null> {
      const { rows } = await database.query<Omit<Company, "role"> & { role: string }>(
        `SELECT ${companyFields} FROM company c
         JOIN company_member m ON m.company_id = c.id
         WHERE m.user_id = $1 AND c.id = $2`,
        [userId, companyId],
      );
      return rows[0] ? mapCompanyRow(rows[0]) : null;
    },
    async createCompany(
      userId: string,
      name: string,
      businessProfile?: BusinessProfile,
      options?: CreateCompanyOptions,
    ): Promise<Company> {
      if (businessProfile !== undefined && !isBusinessProfile(businessProfile, registry))
        throw new Error(t("server.businessProfileUnsupported"));
      const reportingCurrency =
        options?.reportingCurrency !== undefined
          ? options.reportingCurrency
          : defaultReportingCurrency(businessProfile, registry);
      if (!isAppCurrency(reportingCurrency)) {
        throw new Error(t("server.reportingCurrencyInvalid"));
      }
      const financialYearEnd =
        options?.financialYearEnd !== undefined
          ? options.financialYearEnd
          : defaultFinancialYearEnd(businessProfile, registry);
      if (!isValidFinancialYearEnd(financialYearEnd)) {
        throw new Error(t("server.financialYearEndInvalid"));
      }
      const company: Company = {
        id: randomUUID(),
        name: name.trim(),
        businessProfile: businessProfile ?? null,
        vatSettings: { registered: false, effectiveFrom: null },
        lockDate: null,
        reportingCurrency,
        financialYearEnd: { month: financialYearEnd.month, day: financialYearEnd.day },
        role: "owner",
      };
      if (!company.name || company.name.length > 120) {
        throw new Error(t("server.companyNameInvalid"));
      }
      const connection = await database.connect();
      try {
        await connection.query("BEGIN");
        await connection.query(
          `INSERT INTO company (
             id, name, country_code, business_type,
             reporting_currency, financial_year_end_month, financial_year_end_day
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            company.id,
            company.name,
            company.businessProfile?.countryCode ?? null,
            company.businessProfile?.businessType ?? null,
            company.reportingCurrency,
            company.financialYearEnd.month,
            company.financialYearEnd.day,
          ],
        );
        await connection.query(
          "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
          [company.id, userId],
        );
        await seedCompanyCategories(connection, company.id, company.businessProfile, registry);
        await seedInitialCompanyParty(
          connection,
          company.id,
          userId,
          company.businessProfile,
          registry,
        );
        await connection.query("COMMIT");
        return company;
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}
