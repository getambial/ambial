import { describe, expect, it } from "vitest";
import { parseReceiptMetadata } from "./receipt-parser";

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
});
