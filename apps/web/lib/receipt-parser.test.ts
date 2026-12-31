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

  it("extracts real supplier names cleanly on Stripe, German Hetzner, UK Xero, French TVA, and Trainline layouts", () => {
    const stripePdf = [
      "Invoice",
      "Invoice number 8A4F2C10-0012",
      "Date of issue May 3, 2026",
      "Date due May 3, 2026",
      "Vercel Inc.",
      "Bill to",
      "Ambial Ltd",
      "Subtotal $20.00",
      "Total $20.00",
      "Amount paid $20.00",
    ].join("\n");
    expect(parseReceiptMetadata(stripePdf, "Invoice-8A4F2C10-0012.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Vercel Inc.",
      date: "2026-05-03",
      total: { currency: "USD", minorUnits: "2000" },
      reference: "8A4F2C10-0012",
    });

    const hetznerDe = [
      "Rechnung",
      "Rechnungsnummer R00991244",
      "Zahlungsziel 29.04.2026",
      "Rechnungsdatum 15.04.2026",
      "Hetzner Online GmbH",
      "19% MwSt. 7,90 EUR",
      "Gesamtbetrag 49,50 EUR",
    ].join("\n");
    expect(parseReceiptMetadata(hetznerDe, "Hetzner_2026-04-15.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Hetzner Online GmbH",
      date: "2026-04-15",
      total: { currency: "EUR", minorUnits: "4950" },
      vat: { currency: "EUR", minorUnits: "790" },
      reference: "R00991244",
    });

    const ukXero = [
      "TAX INVOICE",
      "Invoice Date: 12 Apr 2026",
      "Invoice Number: INV-2026-0412",
      "VAT GB 123 4567 89",
      "Swift Design Ltd",
      "Subtotal £100.00",
      "Total VAT 20% £20.00",
      "TOTAL GBP £120.00",
    ].join("\n");
    expect(parseReceiptMetadata(ukXero, "INV-2026-0412.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Swift Design Ltd",
      date: "2026-04-12",
      total: { currency: "GBP", minorUnits: "12000" },
      vat: { currency: "GBP", minorUnits: "2000" },
      reference: "INV-2026-0412",
    });

    const frenchTva = [
      "Facture",
      "Page 1 / 1",
      "IBAN FR76 3000 6000 0112 3456 7890 189",
      "VAT FR12345678901",
      "Date de facture : 20/04/2026",
      "Atelier Design Paris SAS",
      "TVA 20% 208,42 EUR",
      "Total TTC 1 250,50 EUR",
    ].join("\n");
    expect(parseReceiptMetadata(frenchTva, "facture.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Atelier Design Paris SAS",
      date: "2026-04-20",
      total: { currency: "EUR", minorUnits: "125050" },
      vat: { currency: "EUR", minorUnits: "20842" },
    });

    const trainline = [
      "Booking confirmation & VAT receipt",
      "Order ref: TL-884192",
      "Date of purchase: 10 Apr 2026",
      "Trainline.com Limited",
      "Total paid £48.50",
    ].join("\n");
    expect(parseReceiptMetadata(trainline, "trainline.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Trainline.com Limited",
      date: "2026-04-10",
      total: { currency: "GBP", minorUnits: "4850" },
      reference: "TL-884192",
    });
  });

  it("handles real-world PDF text quirks: AWS footnotes, Odoo multi-line US dates and dual-amount tax lines, Dutch BTW excl/incl, and ZUGFeRD bare-currency summaries", () => {
    const awsPdf = [
      "* May include estimated US sales tax, VAT, GST and CT",
      "** This is not a VAT invoice",
      "All AWS Services are sold by Amazon Web Services, Inc.",
      "Invoice Number: 42183017",
      "Invoice Date: August 3 , 2014",
      "Total for this invoice $4.11",
    ].join("\n");
    expect(parseReceiptMetadata(awsPdf, "aws.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Amazon Web Services, Inc.",
      date: "2014-08-03",
      total: { currency: "USD", minorUnits: "411" },
      reference: "42183017",
    });

    const odooPdf = [
      "Invoice INV/2023/03/0008",
      "Description Quantity Unit Price Disc.% Taxes Amount",
      "[17589684] Beeswax XL",
      "Invoice Date:",
      "03/20/2023",
      "Due Date:",
      "04/04/2023",
      "Subtotal $ 262.90",
      "Tax 15% on $ 112.90 $ 16.94",
      "Total $ 279.84",
    ].join("\n");
    const odoo = parseReceiptMetadata(odooPdf, "odoo.pdf");
    expect(odoo).toMatchObject({
      source: "pdf-text",
      date: "2023-03-20",
      total: { currency: "USD", minorUnits: "27984" },
      vat: { currency: "USD", minorUnits: "1694" },
      reference: "INV/2023/03/0008",
    });

    const dutchPdf = [
      "FACTUUR.",
      "Dat betaal ik zelf wel.",
      "Coolblue B.V.",
      "993548900Factuurnummer:",
      "19 april 2014Factuurdatum:",
      "€ 717,97''iDEAL'' op 21 april 2015",
      "Subtotaal € 717,97Exclusief BTW € 593,36",
      "BTW 21% € 124,61",
      "Totaal € 717,97",
    ].join("\n");
    expect(parseReceiptMetadata(dutchPdf, "coolblue.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Coolblue B.V.",
      date: "2014-04-19",
      total: { currency: "EUR", minorUnits: "71797" },
      vat: { currency: "EUR", minorUnits: "12461" },
      reference: "993548900",
    });

    const zugferdPdf = [
      "Beispiel-Rechnungen für ZUGFeRD 2.2, (c) FeRD 2022",
      "Seite von1 2",
      "Handelsrechnung (380) 05.03.2018Nr. 471102 vom",
      "Währung: EUR",
      "Verkäufer",
      "Nummer: 549910",
      "Name: Lieferant GmbH",
      "Umsatzsteuer S( ) 275,00 7 19,25",
      "Umsatzsteuer S( ) 198,00 19 37,62",
      "Rechnungssumme ohne USt. 473,00",
      "Steuerbetrag 56,87",
      "Zahlbetrag 529,87",
    ].join("\n");
    expect(parseReceiptMetadata(zugferdPdf, "zugferd.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Lieferant GmbH",
      date: "2018-03-05",
      total: { currency: "EUR", minorUnits: "52987" },
      vat: { currency: "EUR", minorUnits: "5687" },
      reference: "471102",
    });

    const multiRateAndSuffixEdge = [
      "Customer ID: 99210",
      "Sold by: Northstar Cloud Ltd",
      "2026 Invoice number:",
      "7% MwSt. 19,25 EUR",
      "19% MwSt. 37,62 EUR",
      "Steuerbetrag 56,87 EUR",
      "Total 529,87 EUR 2026",
    ].join("\n");
    expect(parseReceiptMetadata(multiRateAndSuffixEdge, "invoice.pdf")).toEqual({
      source: "pdf-text",
      supplier: "Northstar Cloud Ltd",
      total: { currency: "EUR", minorUnits: "52987" },
      vat: { currency: "EUR", minorUnits: "5687" },
    });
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
