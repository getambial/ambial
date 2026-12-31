import { t } from "@/i18n/server";
import "server-only";
import type { CountryPackRegistry } from "@ambial/core/country";
import type { Currency } from "@ambial/core/money";
import type { PoolClient } from "pg";
import { supportsDirectorLoan, type BusinessProfile } from "../../lib/business-profile";
import { countryPackRegistry } from "../../lib/country-packs";
import { DirectorLoanError } from "./error";

export async function requireLoanBusinessProfile(
  client: PoolClient,
  companyId: string,
  registry: CountryPackRegistry = countryPackRegistry,
) {
  const profile = await client.query<{ businessProfile: BusinessProfile | null }>(
    `SELECT CASE WHEN country_code IS NULL THEN NULL
     ELSE jsonb_build_object('countryCode',country_code,'businessType',business_type)
     END AS "businessProfile" FROM company WHERE id = $1 FOR SHARE`,
    [companyId],
  );
  if (!supportsDirectorLoan(profile.rows[0]?.businessProfile, registry))
    throw new DirectorLoanError("validation", t("server.directorLoanBusinessProfileRequired"));
}

export async function lockLoanAccount(
  client: PoolClient,
  companyId: string,
  partyId: string,
  currency: Currency,
) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(["director-loan", companyId, partyId, currency]),
  ]);
}
