import { describe, expect, it } from "vitest";
import {
  invoiceDueDate,
  MAX_COMPANY_LOGO_BYTES,
  sameBillingParty,
  validateBillingCustomer,
  validateBillingParty,
  validateCompanyLogo,
  type BillingParty,
} from "./index";

const logo = "data:image/png;base64,iVBORw0KGgo=";
const party: BillingParty = {
  name: "Example Ltd",
  email: "billing@example.test",
  addressLine1: "1 Example Road",
  addressLine2: "",
  city: "London",
  postalCode: "E1 1AA",
  country: "UK",
};

const profile: BillingParty = {
  ...party,
  companyNumber: " 12345678 ",
  vatNumber: " GB123456789 ",
  logoDataUrl: logo,
  paymentInstructions: "GBP account 12345678\nEUR IBAN TEST1234",
  paymentTermsDays: 30,
  accountNumber: "00123456",
  bankName: "Example Bank",
};

describe("company invoice profile", () => {
  it("preserves invoice identity, branding and payment instructions while normalising text", () => {
    expect(validateBillingParty(profile)).toEqual({
      ...profile,
      companyNumber: "12345678",
      vatNumber: "GB123456789",
    });
    expect(validateBillingParty(party)).toEqual(party);
    expect(validateBillingParty({ ...party, companyNumber: " " })).toEqual(party);
    expect(sameBillingParty(party, { ...party, logoDataUrl: "", paymentTermsDays: 0 })).toBe(true);
  });

  it("excludes seller profile information from saved customers", () => {
    expect(validateBillingCustomer({ ...profile, id: "customer" })).toEqual({
      ...party,
      id: "customer",
    });
  });

  it.each([
    "companyNumber",
    "vatNumber",
    "logoDataUrl",
    "paymentInstructions",
    "accountNumber",
    "bankName",
    "paymentTermsDays",
  ] as const)("detects a change to the reviewed %s", (field) => {
    expect(sameBillingParty(profile, { ...profile, [field]: undefined })).toBe(false);
  });

  it.each([-1, 366, 1.5, Number.NaN])("rejects unsupported payment terms %s", (days) => {
    expect(() => validateBillingParty({ ...party, paymentTermsDays: days })).toThrow("0 to 365");
    expect(() => invoiceDueDate("2026-12-03", days)).toThrow("0 to 365");
  });
});

describe("company logos", () => {
  it("accepts PNG and JPEG data with matching signatures", () => {
    expect(validateCompanyLogo(logo)).toBe(logo);
    const jpeg = "data:image/jpeg;base64,/9j//9k=";
    expect(validateCompanyLogo(jpeg)).toBe(jpeg);
    expect(validateCompanyLogo("")).toBe("");
  });

  it.each([
    "https://example.test/logo.png",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/jpeg;base64,iVBORw0KGgo=",
    "data:image/png;base64,invalid",
    "data:image/png;base64,SGVsbG8=",
  ])("rejects unsupported or mismatched logo data", (value) => {
    expect(() => validateCompanyLogo(value)).toThrow("PNG or JPEG");
  });

  it("rejects oversized logos before storing them in an invoice", () => {
    const oversized = `data:image/png;base64,${btoa(`\x89PNG\r\n\x1a\n${"a".repeat(MAX_COMPANY_LOGO_BYTES)}`)}`;
    expect(() => validateBillingParty({ ...party, logoDataUrl: oversized })).toThrow("96 KB");
  });
});

describe("invoice payment terms", () => {
  it("uses date-only calendar arithmetic across month, leap-year and year boundaries", () => {
    expect(invoiceDueDate("2026-12-03")).toBe("2026-12-03");
    expect(invoiceDueDate("2026-12-03", 30)).toBe("2027-01-02");
    expect(invoiceDueDate("2028-02-28", 1)).toBe("2028-02-29");
    expect(invoiceDueDate("2026-03-28", 2)).toBe("2026-03-30");
  });

  it.each(["2026-02-29", "invalid", "2026-1-01", "9999-12-31"])(
    "rejects invalid date arithmetic",
    (date) => {
      expect(() => invoiceDueDate(date, 1)).toThrow("valid");
    },
  );
});
