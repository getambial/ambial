import { t } from "@/i18n";
import { getCountryPack } from "./country-packs";

const gbPack = getCountryPack("GB");

export const businessCountries = [
  {
    code: "GB",
    name: gbPack?.name ?? t("controls.unitedKingdom"),
    businessTypes: [{ value: "limited-company", label: t("controls.limitedCompany") }],
  },
] as const;

type BusinessCountry = (typeof businessCountries)[number];
export type BusinessProfile = {
  [Country in BusinessCountry as Country["code"]]: {
    countryCode: Country["code"];
    businessType: Country["businessTypes"][number]["value"];
  };
}[BusinessCountry["code"]];

export function isBusinessProfile(value: unknown): value is BusinessProfile {
  return (
    typeof value === "object" &&
    value !== null &&
    "countryCode" in value &&
    "businessType" in value &&
    businessCountries.some(
      (country) =>
        country.code === value.countryCode &&
        country.businessTypes.some((type) => type.value === value.businessType),
    )
  );
}

export function supportsDirectorLoan(profile: BusinessProfile | null | undefined): boolean {
  return profile?.countryCode === "GB" && profile.businessType === "limited-company";
}
