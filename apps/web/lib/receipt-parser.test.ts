import { describe, expect, it } from "vitest";
import { parseReceiptMetadata } from "./receipt-parser";
import { normalizeManualReceiptMetadata } from "./receipts";

describe("parseReceiptMetadata", () => {
  it("extracts supplier, written date, exact GBP total, VAT, and reference from a UK invoice", () => {
    const text = [
      "TAX INVOICE",
      "Acme Hosting Ltd",
      "VAT Registration No: GB123456789",
      "Invoice No: INV-2026-0412",
      "Invoice Date: 12 April 2026",
      "Due Date: 26 April 2026",
      "Managed PostgreSQL cluster  £100.00",
      "Subtotal  £100.00",
      "VAT (20%)  £20.00",
      "Amount due  £120.00",
    ].join("\n");

    expect(parseReceiptMetadata(text, "invoice.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Acme Hosting Ltd",
      date: "2026-04-12",
      total: { currency: "GBP", minorUnits: "12000" },
      vat: { currency: "GBP", minorUnits: "2000" },
      reference: "INV-2026-0412",
    });
  });

  it("extracts USD SaaS invoice details and prefers issue date over due date", () => {
    const text = [
      "Invoice",
      "Northstar Cloud Inc",
      "Receipt #2841-9910",
      "Date due: May 18, 2026",
      "Date of issue: May 3, 2026",
      "Pro plan subscription $49.00",
      "Subtotal $49.00",
      "Total $49.00",
      "Amount paid $49.00",
    ].join("\n");

    expect(parseReceiptMetadata(text, "northstar.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Northstar Cloud Inc",
      date: "2026-05-03",
      total: { currency: "USD", minorUnits: "4900" },
      reference: "2841-9910",
    });
  });

  it("parses EUR amounts with thousands separators into exact minor units without float drift", () => {
    const text = [
      "Hetzner Online GmbH",
      "Invoice Number: R001234567",
      "Date: 04/03/2026",
      "Net amount 1,050.84 EUR",
      "VAT 19% 199.66 EUR",
      "Grand Total €1,250.50",
    ].join("\n");

    expect(parseReceiptMetadata(text, "hetzner.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Hetzner Online GmbH",
      date: "2026-03-04",
      total: { currency: "EUR", minorUnits: "125050" },
      vat: { currency: "EUR", minorUnits: "19966" },
      reference: "R001234567",
    });
  });

  it("ignores impossible calendar dates and drops VAT when it is not smaller than the total", () => {
    const text = [
      "Synthetic Vendor",
      "Invoice Date: 2026-02-30",
      "Payment Date: 2026-02-28",
      "Tax £50.00",
      "Total £40.00",
    ].join("\n");

    expect(parseReceiptMetadata(text, "scan.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Synthetic Vendor",
      date: "2026-02-28",
      total: { currency: "GBP", minorUnits: "4000" },
    });
  });

  it("falls back to filename hints for images and scanned PDFs without embedded text", () => {
    expect(parseReceiptMetadata(null, "2026-03-14_hetzner_cloud_receipt.png")).toEqual({
      source: "filename",
      supplier: "hetzner cloud",
      date: "2026-03-14",
    });
  });

  it("returns null when neither text nor filename carries usable metadata", () => {
    expect(parseReceiptMetadata("", "receipt.pdf")).toBeNull();
    expect(parseReceiptMetadata(null, "scan_001.jpg")).toBeNull();
  });

  it("parses European comma decimals, zero-decimal JPY, and 3-decimal KWD in exact minor units", () => {
    const euInvoice = [
      "Hetzner Online GmbH",
      "Invoice Date: 2026-04-01",
      "MwSt 19% 199,66 €",
      "Gesamtbetrag 1.250,50 €",
    ].join("\n");
    expect(parseReceiptMetadata(euInvoice, "hetzner_de.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Hetzner Online GmbH",
      date: "2026-04-01",
      total: { currency: "EUR", minorUnits: "125050" },
      vat: { currency: "EUR", minorUnits: "19966" },
    });

    const jpyInvoice = ["Tokyo Cloud KK", "Date: 2026-04-02", "Total JPY 15,000"].join("\n");
    expect(parseReceiptMetadata(jpyInvoice, "tokyo.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Tokyo Cloud KK",
      date: "2026-04-02",
      total: { currency: "JPY", minorUnits: "15000" },
    });

    const kwdInvoice = ["Gulf Hosting WLL", "Date: 2026-04-03", "Total KWD 12.500"].join("\n");
    expect(parseReceiptMetadata(kwdInvoice, "gulf.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Gulf Hosting WLL",
      date: "2026-04-03",
      total: { currency: "KWD", minorUnits: "12500" },
    });
  });

  it("detects credit notes and negative totals as refund receipts with positive stored minor units", () => {
    const creditNote = [
      "CREDIT NOTE",
      "Acme Hosting Ltd",
      "Credit Note No: CN-2026-009",
      "Date: 2026-04-18",
      "Total refunded -£45.00",
    ].join("\n");
    expect(parseReceiptMetadata(creditNote, "credit_note.pdf")).toEqual({
      source: "pdf-text",
      documentKind: "refund",
      supplier: "Acme Hosting Ltd",
      date: "2026-04-18",
      total: { currency: "GBP", minorUnits: "4500" },
      reference: "CN-2026-009",
    });
  });

  it("does not misparse English words matching ISO currency codes in lowercase", () => {
    const text = [
      "Stationery Store",
      "Date: 2026-04-10",
      "Pen 12.00",
      "Try 5.00",
      "Total £17.00",
    ].join("\n");
    const parsed = parseReceiptMetadata(text, "stationery.pdf");
    expect(parsed?.total).toEqual({ currency: "GBP", minorUnits: "1700" });
  });

  it("handles trailing numbers on the same line, French space grouping, CNY/JPY yen, and ambiguous 3-decimal commas", () => {
    // Trailing numbers after spaces must not corrupt the parsed total.
    expect(parseReceiptMetadata("Acme Ltd\nTotal: £120.00 20% VAT", "acme.pdf")?.total).toEqual({
      currency: "GBP",
      minorUnits: "12000",
    });
    expect(parseReceiptMetadata("Acme Ltd\nTotal: £10.00 12.00", "acme2.pdf")?.total).toEqual({
      currency: "GBP",
      minorUnits: "1000",
    });
    expect(parseReceiptMetadata("Tokyo Co\nTotal: JPY 15000 2026", "jp.pdf")?.total).toEqual({
      currency: "JPY",
      minorUnits: "15000",
    });

    // French space thousands + comma decimal.
    expect(parseReceiptMetadata("Paris Studio\nTotal 1 250,50 €", "paris.pdf")?.total).toEqual({
      currency: "EUR",
      minorUnits: "125050",
    });

    // `¥` distinguishes 2-decimal CNY from 0-decimal JPY.
    expect(parseReceiptMetadata("Shanghai Supply\nTotal ¥120.00", "cn.pdf")?.total).toEqual({
      currency: "CNY",
      minorUnits: "12000",
    });
    expect(parseReceiptMetadata("Osaka Supply\nTotal ¥15,000", "jp2.pdf")?.total).toEqual({
      currency: "JPY",
      minorUnits: "15000",
    });

    // Ambiguous `KWD 1,250` must not silently scale by 1/1000 into 1.250 KWD.
    expect(parseReceiptMetadata("Gulf Co\nTotal KWD 1,250", "kwd.pdf")?.total).toBeUndefined();

    // Mentioning "Refund policy" must not misclassify a purchase invoice as a refund.
    const policyInvoice = parseReceiptMetadata(
      "Acme Ltd\nInvoice Date: 2026-04-10\nRefund policy: 30 days\nTotal £50.00",
      "policy.pdf",
    );
    expect(policyInvoice?.documentKind).toBeUndefined();
  });
});

describe("normalizeManualReceiptMetadata", () => {
  it("normalises manual edits with exact minor units and rejects invalid types, standalone VAT, dates, and totals", () => {
    expect(
      normalizeManualReceiptMetadata({
        supplier: "  Hetzner Online GmbH  ",
        date: "2026-04-01",
        currency: "eur",
        totalAmount: "120.50",
        vatAmount: "19.24",
        reference: "  R-4410  ",
        documentKind: "purchase",
      }),
    ).toEqual({
      source: "manual",
      supplier: "Hetzner Online GmbH",
      date: "2026-04-01",
      total: { currency: "EUR", minorUnits: "12050" },
      vat: { currency: "EUR", minorUnits: "1924" },
      reference: "R-4410",
    });

    expect(normalizeManualReceiptMetadata({})).toBeNull();
    expect(() => normalizeManualReceiptMetadata({ date: "2026-02-30" })).toThrow(/calendar date/i);
    expect(() => normalizeManualReceiptMetadata({ currency: "GBP", totalAmount: "0.00" })).toThrow(
      /greater than zero/i,
    );
    expect(() =>
      normalizeManualReceiptMetadata({ currency: "GBP", totalAmount: "10.00", vatAmount: "10.00" }),
    ).toThrow(/smaller than the receipt total/i);
    expect(() => normalizeManualReceiptMetadata({ currency: "GBP", vatAmount: "5.00" })).toThrow(
      /receipt total before setting a VAT amount/i,
    );
    expect(() => normalizeManualReceiptMetadata({ supplier: 123 as unknown as string })).toThrow(
      /must be text/i,
    );
    expect(() =>
      normalizeManualReceiptMetadata({ totalAmount: 45 as unknown as string, currency: "GBP" }),
    ).toThrow(/must be text/i);
  });
});
