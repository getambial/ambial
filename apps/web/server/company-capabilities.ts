import "server-only";

import type { CountryPackRegistry } from "@ambial/core/country";
import type { Pool, PoolClient } from "pg";
import { type BusinessProfile, isBusinessProfile } from "../lib/business-profile";
import {
  type CompanyCapabilities,
  getCompanyCapabilities,
  type HistoricalSignals,
  parsePersistedCompanyRole,
} from "../lib/company-capabilities";
import { countryPackRegistry } from "../lib/country-packs";
import type { AppCurrency } from "../lib/currencies";
import type { FinancialYearEnd } from "../lib/financial-year";
import type { Company } from "./company-store";
import { companyReadOnly } from "./company-transaction";
import { getDatabase } from "./database";

class MembershipNotFoundError extends Error {
  constructor() {
    super("Company membership not found");
    this.name = "MembershipNotFoundError";
  }
}

/**
 * Reads company-wide `EXISTS` historical signals inside an active DB transaction.
 * Signals are independent of reporting periods or current balances (e.g. a fully repaid loan
 * or reversed VAT expense still represents booked historical activity).
 */
export async function readCompanyHistoricalSignals(
  client: PoolClient,
  companyId: string,
): Promise<HistoricalSignals> {
  const { rows } = await client.query<{
    director_loans: boolean;
    personal_expenses: boolean;
    vat: boolean;
  }>(
    `SELECT
       (
         EXISTS (SELECT 1 FROM director_loan_advance WHERE company_id = $1)
         OR EXISTS (SELECT 1 FROM director_loan_repayment WHERE company_id = $1)
         OR EXISTS (SELECT 1 FROM personal_expense WHERE company_id = $1)
         OR EXISTS (
           SELECT 1 FROM company_opening_balance
           WHERE company_id = $1 AND account_kind = 'director-loan' AND minor_units <> 0
         )
       ) AS director_loans,
       EXISTS (SELECT 1 FROM personal_expense WHERE company_id = $1) AS personal_expenses,
       (
         EXISTS (SELECT 1 FROM statement_expense WHERE company_id = $1 AND vat_rate_id IS NOT NULL)
         OR EXISTS (SELECT 1 FROM statement_expense_reversal WHERE company_id = $1 AND vat_rate_id IS NOT NULL)
         OR EXISTS (SELECT 1 FROM personal_expense WHERE company_id = $1 AND vat_rate_id IS NOT NULL)
         OR EXISTS (
           SELECT 1 FROM invoice i
           WHERE i.company_id = $1
             AND i.number IS NOT NULL
             AND EXISTS (
               SELECT 1
               FROM jsonb_array_elements(COALESCE(i.terms->'sections', '[]'::jsonb)) AS s,
                    jsonb_array_elements(COALESCE(s->'lines', '[]'::jsonb)) AS l
               WHERE l ? 'tax'
             )
         )
         OR EXISTS (
           SELECT 1 FROM invoice_credit_note cn
           WHERE cn.company_id = $1
             AND (
               cn.tax_minor_units <> 0
               OR EXISTS (
                 SELECT 1
                 FROM jsonb_array_elements(COALESCE(cn.terms->'sections', '[]'::jsonb)) AS s,
                      jsonb_array_elements(COALESCE(s->'lines', '[]'::jsonb)) AS l
                 WHERE l ? 'tax'
               )
             )
         )
       ) AS vat`,
    [companyId],
  );
  const row = rows[0];
  return Object.freeze({
    directorLoans: Boolean(row?.director_loans),
    personalExpenses: Boolean(row?.personal_expenses),
    vat: Boolean(row?.vat),
  });
}

/**
 * Resolves authoritative company metadata and capabilities inside one consistent DB snapshot.
 */
export async function readCompanyWithCapabilitiesInTx(
  client: PoolClient,
  userId: string,
  companyId: string,
  registry: CountryPackRegistry = countryPackRegistry,
): Promise<{ company: Company; capabilities: CompanyCapabilities } | null> {
  const { rows } = await client.query<{
    id: string;
    name: string;
    country_code: string | null;
    business_type: string | null;
    vat_registered: boolean;
    vat_effective_from: string | null;
    lock_date: string | null;
    reporting_currency: AppCurrency;
    financial_year_end: FinancialYearEnd;
    role: string;
  }>(
    `SELECT c.id, c.name, c.country_code, c.business_type,
            c.vat_registered, c.vat_effective_from::text,
            c.books_locked_through::text AS lock_date,
            c.reporting_currency,
            jsonb_build_object('month', c.financial_year_end_month, 'day', c.financial_year_end_day) AS financial_year_end,
            m.role
     FROM company c
     JOIN company_member m ON m.company_id = c.id
     WHERE m.user_id = $1 AND c.id = $2`,
    [userId, companyId],
  );
  const row = rows[0];
  if (!row) return null;

  const candidateProfile =
    row.country_code && row.business_type
      ? { countryCode: row.country_code, businessType: row.business_type }
      : null;
  const businessProfile: BusinessProfile | null = isBusinessProfile(candidateProfile, registry)
    ? candidateProfile
    : null;
  const role = parsePersistedCompanyRole(row.role);
  const vatSettings = {
    registered: row.vat_registered,
    effectiveFrom: row.vat_effective_from,
  };
  const company: Company = {
    id: row.id,
    name: row.name,
    businessProfile,
    vatSettings,
    lockDate: row.lock_date,
    reportingCurrency: row.reporting_currency,
    financialYearEnd: row.financial_year_end,
    role,
  };
  const history = await readCompanyHistoricalSignals(client, companyId);
  // Preserve raw persisted `(country_code, business_type)` when resolving capabilities so
  // unresolved foreign profiles are not mistaken for genuinely unconfirmed legacy companies.
  const capabilities = getCompanyCapabilities({
    company: { businessProfile: candidateProfile, vatSettings },
    role,
    history,
    registry,
  });
  return { company, capabilities };
}

/**
 * Resolves authoritative company capabilities inside an existing DB transaction,
 * verifying membership and reading current company settings + historical signals.
 */
export async function readCompanyCapabilitiesInTx(
  client: PoolClient,
  userId: string,
  companyId: string,
  registry: CountryPackRegistry = countryPackRegistry,
): Promise<CompanyCapabilities | null> {
  const result = await readCompanyWithCapabilitiesInTx(client, userId, companyId, registry);
  return result?.capabilities ?? null;
}

export function companyCapabilitiesStore(
  pool: Pool,
  registry: CountryPackRegistry = countryPackRegistry,
) {
  const readOnly = companyReadOnly(pool, () => new MembershipNotFoundError());
  return {
    async loadCapabilities(userId: string, companyId: string): Promise<CompanyCapabilities | null> {
      try {
        return await readOnly(userId, companyId, (client) =>
          readCompanyCapabilitiesInTx(client, userId, companyId, registry),
        );
      } catch (error) {
        if (error instanceof MembershipNotFoundError) return null;
        throw error;
      }
    },
    async loadCompanyWithCapabilities(
      userId: string,
      companyId: string,
    ): Promise<{ company: Company; capabilities: CompanyCapabilities } | null> {
      try {
        return await readOnly(userId, companyId, (client) =>
          readCompanyWithCapabilitiesInTx(client, userId, companyId, registry),
        );
      } catch (error) {
        if (error instanceof MembershipNotFoundError) return null;
        throw error;
      }
    },
  };
}

export async function loadCompanyCapabilities(
  userId: string,
  companyId: string,
): Promise<CompanyCapabilities | null> {
  return companyCapabilitiesStore(getDatabase()).loadCapabilities(userId, companyId);
}

export async function loadCompanyWithCapabilities(
  userId: string,
  companyId: string,
): Promise<{ company: Company; capabilities: CompanyCapabilities } | null> {
  return companyCapabilitiesStore(getDatabase()).loadCompanyWithCapabilities(userId, companyId);
}
