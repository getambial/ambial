import { describe, expect, it } from "vitest";
import {
  invoiceDueDate,
  sameBillingParty,
  validateBillingCustomer,
  validateBillingParty,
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

  it("preserves customer tax and company numbers while excluding seller banking and branding details", () => {
    expect(validateBillingCustomer({ ...profile, id: "customer" })).toEqual({
      ...party,
      id: "customer",
      companyNumber: "12345678",
      vatNumber: "GB123456789",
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
