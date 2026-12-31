import type { CountryPackRegistry } from "@ambial/core/country";
import { countryPackRegistry } from "./country-packs";

export type BusinessCountryOption = Readonly<{
  code: string;
  name: string;
  businessTypes: readonly Readonly<{ value: string; label: string }>[];
}>;

export function getBusinessCountries(
  registry: CountryPackRegistry = countryPackRegistry,
): readonly BusinessCountryOption[] {
  return registry.packs.map((pack) =>
    Object.freeze({
      code: pack.countryCode,
      name: pack.name,
      businessTypes: Object.freeze(
        pack.entityTypes.map((entity) =>
          Object.freeze({
            value: entity.id,
            label: entity.label,
          }),
        ),
      ),
    }),
  );
}

export const businessCountries: readonly BusinessCountryOption[] = Object.freeze(
  getBusinessCountries(countryPackRegistry),
);

export type BusinessProfile = {
  countryCode: string;
  businessType: string;
};

export function isBusinessProfile(
  value: unknown,
  registry: CountryPackRegistry = countryPackRegistry,
): value is BusinessProfile {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.countryCode !== "string" || typeof candidate.businessType !== "string") {
    return false;
  }
  const pack = registry.get(candidate.countryCode);
  if (!pack) return false;
  return pack.entityTypes.some((entity) => entity.id === candidate.businessType);
}

export function supportsDirectorLoan(
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): boolean {
  if (!profile) return false;
  const entity = registry
    .get(profile.countryCode)
    ?.entityTypes.find((item) => item.id === profile.businessType);
  return entity?.capabilities.directorLoan === true;
}

export function supportsOwnerEquity(
  profile: BusinessProfile | null | undefined,
  registry: CountryPackRegistry = countryPackRegistry,
): boolean {
  if (!profile) return false;
  const entity = registry
    .get(profile.countryCode)
    ?.entityTypes.find((item) => item.id === profile.businessType);
  return entity?.capabilities.ownerEquity === true;
}
