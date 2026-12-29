import { describe, expect, it } from "vitest";
import {
  businessCountries,
  isBusinessProfile,
  isSoleTrader,
  supportsDirectorLoan,
  supportsOwnerEquity,
} from "./business-profile";

describe("Supported business profiles", () => {
  it("accepts the country-specific catalogue and routes UK limited-company vs sole-trader capabilities", () => {
    for (const country of businessCountries)
      for (const type of country.businessTypes)
        expect(isBusinessProfile({ countryCode: country.code, businessType: type.value })).toBe(
          true,
        );
    expect(supportsDirectorLoan({ countryCode: "GB", businessType: "limited-company" })).toBe(true);
    expect(supportsDirectorLoan({ countryCode: "GB", businessType: "sole-trader" })).toBe(false);
    expect(supportsOwnerEquity({ countryCode: "GB", businessType: "sole-trader" })).toBe(true);
    expect(supportsOwnerEquity({ countryCode: "GB", businessType: "limited-company" })).toBe(false);
    expect(isSoleTrader({ countryCode: "GB", businessType: "sole-trader" })).toBe(true);
    expect(isSoleTrader({ countryCode: "GB", businessType: "limited-company" })).toBe(false);
    expect(supportsDirectorLoan(null)).toBe(false);
    expect(supportsOwnerEquity(undefined)).toBe(false);
  });

  it("rejects absent, incomplete and unsupported profiles", () => {
    for (const value of [
      null,
      undefined,
      "GB",
      {},
      { countryCode: "GB" },
      { countryCode: "UK", businessType: "limited-company" },
      { countryCode: "GB", businessType: "partnership" },
      { countryCode: "US", businessType: "limited-company" },
    ])
      expect(isBusinessProfile(value)).toBe(false);
  });
});
