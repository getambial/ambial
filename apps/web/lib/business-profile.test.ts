import { describe, expect, it } from "vitest";
import { businessCountries, isBusinessProfile, supportsDirectorLoan } from "./business-profile";

describe("Supported business profiles", () => {
  it("accepts the country-specific catalogue and enables UK limited-company loans", () => {
    for (const country of businessCountries)
      for (const type of country.businessTypes)
        expect(isBusinessProfile({ countryCode: country.code, businessType: type.value })).toBe(
          true,
        );
    expect(supportsDirectorLoan({ countryCode: "GB", businessType: "limited-company" })).toBe(true);
    expect(supportsDirectorLoan(null)).toBe(false);
    expect(supportsDirectorLoan(undefined)).toBe(false);
  });

  it("rejects absent, incomplete and unsupported profiles", () => {
    for (const value of [
      null,
      undefined,
      "GB",
      {},
      { countryCode: "GB" },
      { countryCode: "UK", businessType: "limited-company" },
      { countryCode: "GB", businessType: "sole-trader" },
      { countryCode: "US", businessType: "limited-company" },
    ])
      expect(isBusinessProfile(value)).toBe(false);
  });
});
