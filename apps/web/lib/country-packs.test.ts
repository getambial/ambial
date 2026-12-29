import type { BillingParty } from "@ambial/core/invoices";
import { describe, expect, it } from "vitest";
import {
  CountryFieldValidationError,
  getCountryFieldSpec,
  getCountryPack,
  resolveAddressCountryCode,
  validateAndNormalizePartyAddress,
  validateAndNormalizeSellerByCountry,
} from "./country-packs";

const baseParty: BillingParty = {
  name: "North Street Studio Ltd",
  email: "billing@example.test",
  addressLine1: "10 Downing Street",
  addressLine2: "",
  city: "London",
  postalCode: "sw1a1aa",
  country: "United Kingdom",
};

describe("countryPackRegistry and per-company / party-scoped field validation", () => {
  it("resolves GB pack and aliases while leaving unregistered international countries unmapped", () => {
    expect(getCountryPack("GB")?.defaultCurrency).toBe("GBP");
    expect(getCountryPack("gb")?.countryCode).toBe("GB");
    expect(getCountryPack(null)).toBeUndefined();
    expect(getCountryPack("US")).toBeUndefined();

    expect(resolveAddressCountryCode("United Kingdom")).toBe("GB");
    expect(resolveAddressCountryCode("UK")).toBe("GB");
    expect(resolveAddressCountryCode("GB")).toBe("GB");
    expect(resolveAddressCountryCode("Scotland")).toBe("GB");
    expect(resolveAddressCountryCode("United States")).toBeUndefined();
    expect(resolveAddressCountryCode("France")).toBeUndefined();
    expect(resolveAddressCountryCode("")).toBeUndefined();

    expect(getCountryFieldSpec("GB", "postcode", "party-address")?.placeholder).toBe("SW1A 1AA");
    expect(getCountryFieldSpec("GB", "vat-number", "company")?.placeholder).toBe("GB123456782");
  });

  it("normalises UK seller registration, bank, and postcode fields for GB companies", () => {
    const result = validateAndNormalizeSellerByCountry(
      {
        ...baseParty,
        companyNumber: "sc 123456",
        vatNumber: "364 6989 38",
        sortCode: "040075",
        accountNumber: "1234 5678",
      },
      "GB",
    );

    expect(result.postalCode).toBe("SW1A 1AA");
    expect(result.companyNumber).toBe("SC123456");
    expect(result.vatNumber).toBe("GB364698938");
    expect(result.sortCode).toBe("04-00-75");
    expect(result.accountNumber).toBe("12345678");
  });

  it("keeps party-scoped postcode validation independent of the company country", () => {
    // UK Ltd with a French billing address keeps its French postcode untouched while still validating UK CRN
    const frenchBranch = validateAndNormalizeSellerByCountry(
      {
        ...baseParty,
        city: "Paris",
        postalCode: "75001",
        country: "France",
        companyNumber: "01234567",
      },
      "GB",
    );
    expect(frenchBranch.postalCode).toBe("75001");
    expect(frenchBranch.companyNumber).toBe("01234567");

    // International US customer invoice address is never rejected by UK postcode rules
    const usCustomer = validateAndNormalizePartyAddress({
      ...baseParty,
      city: "San Francisco",
      postalCode: "94107",
      country: "United States",
    });
    expect(usCustomer.postalCode).toBe("94107");

    // UK customer with malformed postcode is rejected with a clear UK postcode error
    expect(() =>
      validateAndNormalizePartyAddress({
        ...baseParty,
        postalCode: "94107",
        country: "United Kingdom",
      }),
    ).toThrow(CountryFieldValidationError);
  });

  it("rejects invalid UK company number, VAT checksum, sort code, and account number on GB companies", () => {
    for (const [override, fieldId] of [
      [{ companyNumber: "BAD" }, "company-number"],
      [{ vatNumber: "GB123456789" }, "vat-number"],
      [{ sortCode: "1234" }, "sort-code"],
      [{ accountNumber: "12345" }, "account-number"],
    ] as const) {
      try {
        validateAndNormalizeSellerByCountry({ ...baseParty, ...override }, "GB");
        throw new Error(`Expected CountryFieldValidationError for ${fieldId}`);
      } catch (error) {
        expect(error).toBeInstanceOf(CountryFieldValidationError);
        expect((error as CountryFieldValidationError).fieldId).toBe(fieldId);
      }
    }
  });

  it("skips company-scoped validation when company country is unconfirmed (null)", () => {
    const unconfirmed = validateAndNormalizeSellerByCountry(
      { ...baseParty, vatNumber: "GB123456789", companyNumber: "12345678" },
      null,
    );
    // Party address is still UK so postcode normalises, while company VAT is left untouched until profile is confirmed
    expect(unconfirmed.postalCode).toBe("SW1A 1AA");
    expect(unconfirmed.vatNumber).toBe("GB123456789");
  });
});
