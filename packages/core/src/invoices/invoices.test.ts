import { describe, expect, it } from "vitest";

import { parseMoney } from "../money/index";
import {
  type BillingCustomer,
  canMatchInvoicePayment,
  type Invoice,
  type InvoiceLine,
  type InvoiceSection,
  invoiceSections,
  issueInvoice,
  lineAmount,
  sameInvoiceTerms,
  sectionAmount,
  validateInvoiceTerms,
  validateInvoiceForIssue,
} from "./index";

const invoice: Invoice = {
  customer: "Example Client",
  description: "Consulting",
  amount: "600.00",
  issueDate: "2026-11-20",
  dueDate: "2026-11-30",
  issuedAt: "2026-11-20T10:00:00Z",
};

const buyer: BillingCustomer = {
  id: "client",
  name: "Example Client",
  addressLine1: "14 Market Street",
  addressLine2: "",
  city: "London",
  postalCode: "EC1A 1BB",
  country: "United Kingdom",
  email: "accounts@example.com",
};
const seller = { ...buyer, name: "Example Ltd", email: "billing@example.com" };

const line: InvoiceLine = {
  id: "consulting",
  description: "Consulting",
  quantity: "1",
  unit: "hours",
  rate: "600.00",
};

const section: InvoiceSection = { id: "services", title: "Services", lines: [line] };

describe("invoice sections", () => {
  it("allows a fixed-fee line without a unit", () => {
    const terms = validateInvoiceTerms({
      ...invoice,
      sections: [{ ...section, lines: [{ ...line, quantity: "1", unit: "", rate: "600.00" }] }],
    });
    expect(terms.amount).toBe("600.00");
    expect(terms.sections?.[0]?.lines[0]?.unit).toBe("");
  });

  it("preserves the amount and description of invoices saved before sections", () => {
    expect(invoiceSections(invoice)).toEqual([
      {
        id: "legacy-section",
        title: "Services",
        lines: [{ ...line, id: "legacy-line", unit: "item" }],
      },
    ]);
    expect(validateInvoiceTerms(invoice).amount).toBe("600.00");
    expect(validateInvoiceTerms(invoice).sections).toBeUndefined();
  });

  it.each([
    ["3", "33.33", 9999n],
    ["0.5", "0.01", 1n],
    ["0.49999999999999999999", "0.01", 0n],
    ["1.005", "1.00", 101n],
    ["0.1", "0.70", 7n],
    ["9007199254740993", "1.00", 900719925474099300n],
    ["1.25", "0", 0n],
  ])("rounds %s × £%s to %s pence exactly", (quantity, rate, minorUnits) => {
    expect(lineAmount({ ...line, quantity, rate })).toEqual({ currency: "GBP", minorUnits });
  });

  it("sums rounded lines and derives the invoice amount from sections without VAT", () => {
    const first = { ...line, id: "first", quantity: "0.5", rate: "0.01" };
    const second = { ...first, id: "second" };
    const sections = [
      { ...section, lines: [first, second] },
      { ...section, id: "delivery", lines: [{ ...line, id: "delivery-line", rate: "12.34" }] },
    ];
    expect(sectionAmount(sections[0] ?? section).minorUnits).toBe(2n);
    expect(validateInvoiceTerms({ ...invoice, amount: "999.99", sections }).amount).toBe("12.36");
  });

  it.each(["0", "-1", ".5", "01", "1e2", "1\n", "", " 1"])(
    "rejects invalid quantities %j",
    (quantity) => expect(() => lineAmount({ ...line, quantity })).toThrow(),
  );

  it.each(["-0.01", "1.001", "1e2", "", "NaN"])("rejects invalid GBP rates %j", (rate) => {
    expect(() => lineAmount({ ...line, rate })).toThrow();
  });

  it.each([
    [],
    [{ ...section, title: " " }],
    [{ ...section, lines: [] }],
    [{ ...section, lines: [{ ...line, description: "" }] }],
    [section, section],
    [{ ...section, lines: [line, line] }],
    [{ ...section, lines: [{ ...line, rate: "0" }] }],
  ])("rejects incomplete or ambiguous sections %j", (...sections) => {
    expect(() => validateInvoiceTerms({ ...invoice, sections })).toThrow();
  });

  it("copies and freezes line content when issuing", () => {
    const original = {
      ...invoice,
      buyer: { ...buyer },
      seller: { ...seller },
      issuedAt: undefined,
      sections: structuredClone([section]),
    };
    const issued = issueInvoice(original, structuredClone(original), new Date("2026-11-20"));
    const issuedSection = issued.sections?.[0];
    const originalLine = original.sections[0]?.lines[0];
    if (!issuedSection || !originalLine) throw new Error("Missing test section");
    originalLine.description = "Changed outside the issued invoice";
    expect(issuedSection.lines[0]?.description).toBe("Consulting");
    expect(Object.isFrozen(issued.sections)).toBe(true);
    expect(Object.isFrozen(issuedSection)).toBe(true);
    expect(Object.isFrozen(issuedSection.lines)).toBe(true);
    expect(Object.isFrozen(issuedSection.lines[0])).toBe(true);
  });

  it.each([
    { ...section, title: "Delivery" },
    { ...section, id: "other-section" },
    { ...section, lines: [{ ...line, id: "other-line" }] },
    { ...section, lines: [{ ...line, description: "Different work" }] },
    { ...section, lines: [{ ...line, unit: "days" }] },
    { ...section, lines: [{ ...line, quantity: "2", rate: "300.00" }] },
  ])("rejects stale confirmations even when the amount is unchanged %j", (changed) => {
    const expected = { ...invoice, sections: [section] };
    const current = { ...invoice, sections: [changed] };
    expect(sameInvoiceTerms(current, expected)).toBe(false);
    expect(() => issueInvoice(current, expected, new Date())).toThrow("invoice changed");
  });
});

describe("invoice receipt eligibility", () => {
  it("refuses unlike currencies with the same numerical amount", () => {
    expect(
      canMatchInvoicePayment(invoice, {
        amount: parseMoney("600.00", "EUR"),
        date: "2026-11-25",
      }),
    ).toBe(false);
  });

  it("refuses outgoing money and payments before the invoice issue date", () => {
    expect(
      canMatchInvoicePayment(invoice, {
        amount: parseMoney("-600.00", "GBP"),
        date: "2026-11-25",
      }),
    ).toBe(false);
    expect(
      canMatchInvoicePayment(invoice, {
        amount: parseMoney("600.00", "GBP"),
        date: "2026-11-19",
      }),
    ).toBe(false);
  });

  it("supports explicit non-GBP invoice currencies and refuses mismatched payment currencies", () => {
    const eurDraft = validateInvoiceTerms({
      ...invoice,
      buyer,
      seller,
      currency: "EUR",
      sections: [
        {
          id: "s1",
          title: "Consulting",
          lines: [
            { id: "l1", description: "Workshop", quantity: "2", unit: "hours", rate: "300.00" },
          ],
        },
      ],
    });
    const issued = issueInvoice(eurDraft, eurDraft, new Date("2026-11-20T09:00:00Z"));
    expect(issued.currency).toBe("EUR");
    expect(
      canMatchInvoicePayment(issued, {
        amount: parseMoney("600.00", "EUR"),
        date: "2026-11-25",
      }),
    ).toBe(true);
    expect(
      canMatchInvoicePayment(issued, {
        amount: parseMoney("600.00", "GBP"),
        date: "2026-11-25",
      }),
    ).toBe(false);
  });
});

describe("invoice billing snapshots", () => {
  it("saves a name-only draft but requires billing addresses and company contact before issue", () => {
    const draft = validateInvoiceTerms(invoice);
    expect(draft.customer).toBe("Example Client");
    expect(() => validateInvoiceForIssue(draft)).toThrow("customer billing details");
    const incompleteBuyer = { ...buyer, addressLine1: "" };
    const incomplete = validateInvoiceTerms({ ...draft, buyer: incompleteBuyer, seller });
    expect(incomplete.buyer?.addressLine1).toBe("");
    expect(() => issueInvoice(incomplete, incomplete, new Date())).toThrow("customer address");
    expect(() =>
      validateInvoiceForIssue({ ...draft, buyer, seller: { ...seller, email: "" } }),
    ).toThrow("company email");
    expect(() =>
      validateInvoiceForIssue({ ...draft, buyer: { ...buyer, email: "invalid" }, seller }),
    ).toThrow("customer email");
  });

  it("copies and freezes buyer and seller details at issue", () => {
    const draft = { ...invoice, issuedAt: undefined, buyer: { ...buyer }, seller: { ...seller } };
    const issued = issueInvoice(draft, structuredClone(draft), new Date("2026-11-20"));
    draft.buyer.addressLine1 = "Changed buyer address";
    draft.seller.email = "changed@example.com";
    expect(issued.buyer?.addressLine1).toBe("14 Market Street");
    expect(issued.seller?.email).toBe("billing@example.com");
    expect(Object.isFrozen(issued.buyer)).toBe(true);
    expect(Object.isFrozen(issued.seller)).toBe(true);
    expect(Object.isFrozen(issued)).toBe(true);
  });

  it("includes every party field and customer identity in the exact issue confirmation", () => {
    const draft = { ...invoice, issuedAt: undefined, buyer, seller };
    for (const field of [
      "name",
      "addressLine1",
      "addressLine2",
      "city",
      "postalCode",
      "country",
      "email",
    ] as const) {
      expect(sameInvoiceTerms(draft, { ...draft, buyer: { ...buyer, [field]: "changed" } })).toBe(
        false,
      );
      expect(sameInvoiceTerms(draft, { ...draft, seller: { ...seller, [field]: "changed" } })).toBe(
        false,
      );
    }
    expect(() =>
      issueInvoice(draft, { ...draft, buyer: { ...buyer, id: "other" } }, new Date()),
    ).toThrow("invoice changed");
  });

  it("refuses an ambiguous customer name and leaves historical issued invoices intact", () => {
    expect(() =>
      validateInvoiceTerms({ ...invoice, buyer: { ...buyer, name: "Other company" } }),
    ).toThrow("must match");
    expect(issueInvoice(invoice, invoice, new Date())).toBe(invoice);
    expect(invoice.buyer).toBeUndefined();
    expect(invoice.seller).toBeUndefined();
  });
});
