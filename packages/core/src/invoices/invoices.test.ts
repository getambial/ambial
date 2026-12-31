import { describe, expect, it } from "vitest";

import { parseMoney } from "../money/index";
import {
  type BillingCustomer,
  canMatchInvoicePayment,
  type Invoice,
  type InvoiceLine,
  type InvoiceLineTax,
  type InvoiceSection,
  InvoiceValidationError,
  invoiceNetAmount,
  invoiceSections,
  invoiceTaxAmount,
  invoiceTaxSummary,
  invoiceTotals,
  issueInvoice,
  lineAmount,
  sameInvoiceTerms,
  sectionAmount,
  validateBillingCustomer,
  validateInvoiceTerms,
  validateInvoiceForIssue,
} from "./index";

const invoice: Invoice = {
  customer: "Example Client",
  description: "Consulting",
  amount: "600.00",
  currency: "GBP",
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
    expect(lineAmount({ ...line, quantity, rate }, "GBP")).toEqual({ currency: "GBP", minorUnits });
  });

  it("sums rounded lines and derives the invoice amount from sections without VAT", () => {
    const first = { ...line, id: "first", quantity: "0.5", rate: "0.01" };
    const second = { ...first, id: "second" };
    const sections = [
      { ...section, lines: [first, second] },
      { ...section, id: "delivery", lines: [{ ...line, id: "delivery-line", rate: "12.34" }] },
    ];
    expect(sectionAmount(sections[0] ?? section, "GBP").minorUnits).toBe(2n);
    expect(validateInvoiceTerms({ ...invoice, amount: "999.99", sections }).amount).toBe("12.36");
  });

  it.each(["0", "-1", ".5", "01", "1e2", "1\n", "", " 1"])(
    "rejects invalid quantities %j",
    (quantity) => expect(() => lineAmount({ ...line, quantity }, "GBP")).toThrow(),
  );

  it.each(["-0.01", "1.001", "1e2", "", "NaN"])("rejects invalid GBP rates %j", (rate) => {
    expect(() => lineAmount({ ...line, rate }, "GBP")).toThrow();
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

describe("invoice line tax", () => {
  const std20: InvoiceLineTax = {
    rateId: "uk-std-20",
    code: "STD20",
    name: "Standard rate (20%)",
    percentage: "20",
    treatment: "standard",
  };
  const red5: InvoiceLineTax = {
    rateId: "uk-red-5",
    code: "RED5",
    name: "Reduced rate (5%)",
    percentage: "5",
    treatment: "reduced",
  };
  const zero: InvoiceLineTax = {
    rateId: "uk-zero",
    code: "ZERO",
    name: "Zero rated (0%)",
    percentage: "0",
    treatment: "zero",
  };
  const rc20: InvoiceLineTax = {
    rateId: "uk-rc-20",
    code: "RC20",
    name: "Reverse charge (20%)",
    percentage: "20",
    treatment: "reverse-charge",
  };

  it("computes net, per-rate rounded tax, and gross payable total across mixed rates", () => {
    const terms = validateInvoiceTerms({
      ...invoice,
      buyer,
      seller,
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            // Two 0.03 lines at 20%: per-rate sums to 0.06 -> 20% = 0.01 (per-line would be 0.02)
            { id: "l1", description: "Item A", quantity: "1", unit: "", rate: "0.03", tax: std20 },
            { id: "l2", description: "Item B", quantity: "1", unit: "", rate: "0.03", tax: std20 },
            {
              id: "l3",
              description: "Reduced",
              quantity: "1",
              unit: "",
              rate: "100.00",
              tax: red5,
            },
            { id: "l4", description: "Zero", quantity: "1", unit: "", rate: "50.00", tax: zero },
          ],
        },
      ],
    });

    expect(terms.netAmount).toBe("150.06");
    expect(terms.taxAmount).toBe("5.01");
    expect(terms.amount).toBe("155.07");
    expect(invoiceNetAmount(terms).minorUnits).toBe(15006n);
    expect(invoiceTaxAmount(terms).minorUnits).toBe(501n);
    expect(invoiceNetAmount(terms).minorUnits + invoiceTaxAmount(terms).minorUnits).toBe(15507n);

    const summary = invoiceTaxSummary(terms);
    expect(summary?.byRate).toHaveLength(3);
    expect(summary?.totalGross.minorUnits).toBe(15507n);

    const issued = issueInvoice(terms, structuredClone(terms), new Date("2026-11-20T10:00:00Z"));
    expect(
      canMatchInvoicePayment(issued, {
        amount: parseMoney("150.06", "GBP"),
        date: "2026-11-21",
      }),
    ).toBe(false);
    expect(
      canMatchInvoicePayment(issued, {
        amount: parseMoney("155.07", "GBP"),
        date: "2026-11-21",
      }),
    ).toBe(true);
  });

  it("charges zero output tax on reverse-charge invoice lines while tracking notional reverse-charge tax", () => {
    const terms = validateInvoiceTerms({
      ...invoice,
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [{ ...line, rate: "250.00", tax: rc20 }],
        },
      ],
    });
    expect(terms.netAmount).toBe("250.00");
    expect(terms.taxAmount).toBe("0.00");
    expect(terms.amount).toBe("250.00");
    expect(invoiceTaxSummary(terms)?.totalReverseChargeTax.minorUnits).toBe(5000n);
  });

  it("supports 0-decimal, 3-decimal, and beyond-MAX_SAFE_INTEGER taxed invoices", () => {
    const jpy = validateInvoiceTerms({
      ...invoice,
      currency: "JPY",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [{ ...line, rate: "1000", tax: { ...std20, percentage: "10" } }],
        },
      ],
    });
    expect(jpy.netAmount).toBe("1000");
    expect(jpy.taxAmount).toBe("100");
    expect(jpy.amount).toBe("1100");

    const kwd = validateInvoiceTerms({
      ...invoice,
      currency: "KWD",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [{ ...line, rate: "10.000", tax: red5 }],
        },
      ],
    });
    expect(kwd.netAmount).toBe("10.000");
    expect(kwd.taxAmount).toBe("0.500");
    expect(kwd.amount).toBe("10.500");

    const huge = validateInvoiceTerms({
      ...invoice,
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [{ ...line, quantity: "1", rate: "9007199254740993.00", tax: std20 }],
        },
      ],
    });
    expect(huge.netAmount).toBe("9007199254740993.00");
    expect(huge.taxAmount).toBe("1801439850948198.60");
    expect(huge.amount).toBe("10808639105689191.60");
  });

  it("detects line tax changes in sameInvoiceTerms and freezes tax on issue", () => {
    const draft = validateInvoiceTerms({
      ...invoice,
      buyer,
      seller,
      sections: [{ ...section, lines: [{ ...line, tax: { ...std20 } }] }],
    });
    expect(
      sameInvoiceTerms(draft, {
        ...draft,
        sections: [{ ...section, lines: [{ ...line, tax: { ...red5 } }] }],
      }),
    ).toBe(false);
    expect(
      sameInvoiceTerms(draft, {
        ...draft,
        taxAmount: "0.00",
      }),
    ).toBe(false);
    const issued = issueInvoice(draft, structuredClone(draft), new Date("2026-11-20T10:00:00Z"));
    expect(Object.isFrozen(issued.sections?.[0]?.lines[0]?.tax)).toBe(true);
  });

  it("rejects half-taxed invoices, invalid line tax definitions, conflicting rates, and sectionless tax totals", () => {
    expect(() =>
      validateInvoiceTerms({
        ...invoice,
        sections: [
          {
            ...section,
            lines: [
              { ...line, id: "taxed", tax: std20 },
              { ...line, id: "untaxed" },
            ],
          },
        ],
      }),
    ).toThrow(/tax rate for every invoice line/i);

    expect(() =>
      validateInvoiceTerms({
        ...invoice,
        sections: [
          {
            ...section,
            lines: [{ ...line, tax: { ...zero, percentage: "20" } }],
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      validateInvoiceTerms({
        ...invoice,
        sections: [
          {
            ...section,
            lines: [
              { ...line, id: "a", tax: std20 },
              { ...line, id: "b", tax: { ...std20, percentage: "15" } },
            ],
          },
        ],
      }),
    ).toThrow(/Conflicting tax rate/);

    expect(() =>
      validateInvoiceTerms({
        ...invoice,
        sections: [
          {
            ...section,
            lines: [{ ...line, tax: null as unknown as InvoiceLineTax }],
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      validateInvoiceTerms({
        ...invoice,
        netAmount: "500.00",
        taxAmount: "100.00",
      }),
    ).toThrow(/require invoice lines/i);

    expect(invoiceTaxSummary(invoice)).toBeNull();
    expect(invoiceNetAmount(invoice).minorUnits).toBe(60000n);
    expect(invoiceTaxAmount(invoice).minorUnits).toBe(0n);
  });

  it("reports net issuedIncome and gross outstanding/overdue in invoiceTotals across lifecycle states", () => {
    const draft = validateInvoiceTerms({
      ...invoice,
      buyer,
      seller,
      sections: [{ ...section, lines: [{ ...line, rate: "100.00", tax: std20 }] }],
    });
    expect(invoiceTotals(draft, "2026-11-25")).toMatchObject({
      issuedIncome: { minorUnits: 0n },
      outstanding: { minorUnits: 0n },
      overdue: { minorUnits: 0n },
      status: "draft",
    });

    const issued = issueInvoice(draft, structuredClone(draft), new Date("2026-11-20T10:00:00Z"));
    expect(invoiceTotals(issued, "2026-11-25")).toMatchObject({
      issuedIncome: { minorUnits: 10000n },
      outstanding: { minorUnits: 12000n },
      overdue: { minorUnits: 0n },
      status: "unpaid",
    });
    expect(invoiceTotals(issued, "2026-12-01")).toMatchObject({
      issuedIncome: { minorUnits: 10000n },
      outstanding: { minorUnits: 12000n },
      overdue: { minorUnits: 12000n },
      status: "overdue",
    });
    expect(
      invoiceTotals(
        { ...issued, payment: { lineId: "tx-1", approvedAt: "2026-11-22T12:00:00Z" } },
        "2026-12-01",
      ),
    ).toMatchObject({
      issuedIncome: { minorUnits: 10000n },
      outstanding: { minorUnits: 0n },
      overdue: { minorUnits: 0n },
      status: "paid",
    });
  });

  it("pools same-rate lines across different sections, supports exempt/outside-scope, and rejects stale issue totals and duplicate trimmed IDs", () => {
    const exempt: InvoiceLineTax = {
      rateId: "uk-exempt",
      code: "EXEMPT",
      name: "Exempt",
      percentage: "0",
      treatment: "exempt",
    };
    const oos: InvoiceLineTax = {
      rateId: "uk-oos",
      code: "OOS",
      name: "Outside scope",
      percentage: "0",
      treatment: "outside-scope",
    };
    const crossSection = validateInvoiceTerms({
      ...invoice,
      buyer,
      seller,
      sections: [
        {
          id: " s1 ",
          title: "Part 1",
          lines: [
            { id: " l1 ", description: "A", quantity: "1", unit: "", rate: "0.03", tax: std20 },
            { id: "l2", description: "Free", quantity: "1", unit: "", rate: "0.00", tax: exempt },
          ],
        },
        {
          id: "s2",
          title: "Part 2",
          lines: [
            { id: "l3", description: "B", quantity: "1", unit: "", rate: "0.03", tax: std20 },
            { id: "l4", description: "Export", quantity: "1", unit: "", rate: "10.00", tax: oos },
          ],
        },
      ],
    });
    expect(crossSection.sections?.[0]?.id).toBe("s1");
    expect(crossSection.sections?.[0]?.lines[0]?.id).toBe("l1");
    expect(crossSection.netAmount).toBe("10.06");
    expect(crossSection.taxAmount).toBe("0.01");
    expect(crossSection.amount).toBe("10.07");

    // Stale totals matching between draft and expected must be rejected rather than silently re-priced on issue
    const staleDraft = { ...crossSection, amount: "10.06", taxAmount: "0.00" };
    expect(() =>
      issueInvoice(staleDraft, structuredClone(staleDraft), new Date("2026-11-20T10:00:00Z")),
    ).toThrow(InvoiceValidationError);

    // Duplicate trimmed line IDs fail as duplicate ID error (not line-tax-invalid)
    expect(() =>
      validateInvoiceTerms({
        ...invoice,
        sections: [
          {
            ...section,
            lines: [
              { ...line, id: "l1", tax: std20 },
              { ...line, id: " l1 ", tax: std20 },
            ],
          },
        ],
      }),
    ).toThrow(/unique ID/);

    // Invalid currency and malformed sections passed directly to invoiceTaxSummary
    try {
      invoiceTaxSummary({ ...invoice, currency: "XXX" as "GBP" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvoiceValidationError);
      expect((error as InvoiceValidationError).code).toBe("currency-unsupported");
    }

    try {
      validateInvoiceTerms({
        ...invoice,
        sections: [
          {
            ...section,
            lines: [{ ...line, tax: { ...zero, percentage: "20" } }],
          },
        ],
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvoiceValidationError);
      expect((error as InvoiceValidationError).code).toBe("line-tax-invalid");
    }

    // Untaxed sectioned invoice drops stale netAmount/taxAmount and preserves input tax isolation
    const mutableTax = { ...std20 };
    const validated = validateInvoiceTerms({
      ...invoice,
      sections: [{ ...section, lines: [{ ...line, tax: mutableTax }] }],
    });
    mutableTax.percentage = "5";
    expect(validated.sections?.[0]?.lines[0]?.tax?.percentage).toBe("20");
    const untaxed = validateInvoiceTerms({
      ...invoice,
      netAmount: "100.00",
      taxAmount: "20.00",
      sections: [section],
    });
    expect(untaxed.netAmount).toBeUndefined();
    expect(untaxed.taxAmount).toBeUndefined();
  });

  it("supports 0-decimal (JPY) and 3-decimal (KWD) invoices, requires explicit currency, and preserves buyer tax identifiers", () => {
    const jpy = validateInvoiceTerms({
      ...invoice,
      currency: "JPY",
      amount: "0",
      sections: [
        {
          id: "s1",
          title: "Tokyo",
          lines: [
            { id: "l1", description: "Consulting", quantity: "2", unit: "days", rate: "5000" },
          ],
        },
      ],
    });
    expect(jpy.currency).toBe("JPY");
    expect(jpy.amount).toBe("10000");
    expect(() => lineAmount({ ...line, rate: "100.5" }, "JPY")).toThrow();
    expect(() => lineAmount({ ...line, rate: "-1" }, "JPY")).toThrow(/¥0 JPY/);

    const kwd = validateInvoiceTerms({
      ...invoice,
      currency: "KWD",
      amount: "0.000",
      sections: [
        {
          id: "s1",
          title: "Kuwait",
          lines: [{ id: "l1", description: "Audit", quantity: "1", unit: "item", rate: "12.345" }],
        },
      ],
    });
    expect(kwd.currency).toBe("KWD");
    expect(kwd.amount).toBe("12.345");
    expect(invoiceNetAmount(kwd)).toEqual({ currency: "KWD", minorUnits: 12345n });
    expect(() => validateInvoiceTerms({ ...invoice, currency: "KWD", amount: "0.000" })).toThrow(
      /KWD0\.000 KWD/,
    );

    // Omitted currency fails closed with currency-unsupported rather than silently defaulting to GBP.
    expect(() =>
      validateInvoiceTerms({ ...invoice, currency: undefined as unknown as "GBP" }),
    ).toThrow(InvoiceValidationError);
    try {
      validateInvoiceTerms({ ...invoice, currency: undefined as unknown as "GBP" });
      expect.unreachable();
    } catch (error) {
      expect((error as InvoiceValidationError).code).toBe("currency-unsupported");
      expect((error as InvoiceValidationError).message).not.toContain("GBP");
    }

    // BillingCustomer preserves vatNumber & companyNumber while stripping seller-only banking fields.
    const validatedBuyer = validateBillingCustomer({
      ...buyer,
      vatNumber: " NL123456789B01 ",
      companyNumber: " 87654321 ",
      iban: "NL91ABNA0417164300",
      logoDataUrl: "data:image/png;base64,abc",
    });
    expect(validatedBuyer.vatNumber).toBe("NL123456789B01");
    expect(validatedBuyer.companyNumber).toBe("87654321");
    expect(validatedBuyer.iban).toBeUndefined();
    expect(validatedBuyer.logoDataUrl).toBeUndefined();
    expect(() =>
      validateBillingCustomer({ ...buyer, vatNumber: 12345 as unknown as string }),
    ).toThrow(InvoiceValidationError);
  });
});
