import "server-only";

import type { Pool, PoolClient } from "pg";
import { type BusinessProfile, isBusinessProfile } from "../lib/business-profile";
import {
  type CompanyCapabilities,
  getCompanyCapabilities,
  type HistoricalSignals,
} from "../lib/company-capabilities";
import { companyReadOnly } from "./company-transaction";
import { getDatabase } from "./database";

/**
 * Reads lightweight, company-wide `EXISTS` historical signals inside an active DB transaction.
 * Signals are independent of reporting periods or current balances (e.g. a fully repaid loan
 * or reversed expense still represents booked historical activity).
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
 * Resolves authoritative company capabilities inside an existing DB transaction,
 * verifying membership and reading current company settings + historical signals.
 */
export async function readCompanyCapabilitiesInTx(
  client: PoolClient,
  userId: string,
  companyId: string,
): Promise<CompanyCapabilities | null> {
  const { rows } = await client.query<{
    country_code: string | null;
    business_type: string | null;
    vat_registered: boolean;
    vat_effective_from: string | null;
    role: string;
  }>(
    `SELECT c.country_code, c.business_type, c.vat_registered, c.vat_effective_from::text, m.role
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
  const businessProfile: BusinessProfile | null = isBusinessProfile(candidateProfile)
    ? candidateProfile
    : null;
  const history = await readCompanyHistoricalSignals(client, companyId);

  return getCompanyCapabilities({
    company: {
      businessProfile,
      vatSettings: {
        registered: row.vat_registered,
        effectiveFrom: row.vat_effective_from,
      },
    },
    role: row.role,
    history,
  });
}

export function companyCapabilitiesStore(pool: Pool) {
  const readOnly = companyReadOnly(pool, () => new Error("Company unavailable"));
  return {
    async loadCapabilities(userId: string, companyId: string): Promise<CompanyCapabilities | null> {
      try {
        return await readOnly(userId, companyId, (client) =>
          readCompanyCapabilitiesInTx(client, userId, companyId),
        );
      } catch {
        return null;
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
