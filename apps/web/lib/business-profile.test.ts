import { describe, expect, it } from "vitest";
import {
  businessCountries,
  isBusinessProfile,
  supportsDirectorLoan,
  supportsOwnerEquity,
} from "./business-profile";

describe("Supported business profiles", () => {
  it("accepts the country-pack catalogue and routes canonical entity capabilities", () => {
    for (const country of businessCountries)
      for (const type of country.businessTypes)
        expect(isBusinessProfile({ countryCode: country.code, businessType: type.value })).toBe(
          true,
        );
    expect(supportsDirectorLoan({ countryCode: "GB", businessType: "uk-ltd" })).toBe(true);
    expect(supportsDirectorLoan({ countryCode: "GB", businessType: "uk-sole-trader" })).toBe(false);
    expect(supportsOwnerEquity({ countryCode: "GB", businessType: "uk-sole-trader" })).toBe(true);
    expect(supportsOwnerEquity({ countryCode: "GB", businessType: "uk-ltd" })).toBe(false);
    expect(supportsDirectorLoan(null)).toBe(false);
    expect(supportsOwnerEquity(undefined)).toBe(false);
  });

  it("rejects absent, incomplete, legacy and unsupported profiles", () => {
    for (const value of [
      null,
      undefined,
      "GB",
      {},
      { countryCode: "GB" },
      { countryCode: "UK", businessType: "uk-ltd" },
      { countryCode: "GB", businessType: "limited-company" },
      { countryCode: "GB", businessType: "sole-trader" },
      { countryCode: "GB", businessType: "partnership" },
      { countryCode: "US", businessType: "uk-ltd" },
    ])
      expect(isBusinessProfile(value)).toBe(false);
  });
});
