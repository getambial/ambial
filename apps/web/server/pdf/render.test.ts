import type { BillingCustomer, BillingParty, Invoice } from "@ambial/core/invoices";
import { createMoney } from "@ambial/core/money";
import { extractText } from "unpdf";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockGetPublicInvoice = vi.fn();
const mockGetPublicCreditNote = vi.fn();
vi.mock("@/server/invoices", () => ({
  getPublicInvoice: (...args: unknown[]) => mockGetPublicInvoice(...args),
  getPublicCreditNote: (...args: unknown[]) => mockGetPublicCreditNote(...args),
}));

import { GET as getCreditNotePdfRoute } from "@/app/credit-note/[token]/pdf/route";
import { GET as getInvoicePdfRoute } from "@/app/invoice/[token]/pdf/route";
import {
  type IssuedInvoice,
  type PublicCreditNote,
  publicCreditNotePath,
  publicCreditNotePdfPath,
  publicInvoicePath,
  publicInvoicePdfPath,
} from "@/lib/invoices";
import { formatPdfMoney, safePdfFilename, safePdfLogoDataUrl } from "./invoice-document";
import { pdfDownloadResponse, renderCreditNotePdf, renderInvoicePdf } from "./render";

// Minimal valid 1x1 transparent PNG
const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
// Valid JPEG magic header (FF D8 FF)
const VALID_JPEG_HEADER_DATA_URL = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")}`;

const SELLER: BillingParty = {
  name: "North Street Studio Ltd",
  addressLine1: "24 North Street",
  addressLine2: "Studio 3",
  city: "Bristol",
  postalCode: "BS1 4AB",
  country: "United Kingdom",
  email: "billing@northstreet.test",
  companyNumber: "12345678",
  vatNumber: "GB123456789",
  logoDataUrl: VALID_PNG_DATA_URL,
  accountHolder: "North Street Studio Ltd",
  bankName: "Starling Bank",
  sortCode: "60-83-71",
  accountNumber: "12345678",
  iban: "GB29NWBK60161331926819",
  bic: "SRLGGB2L",
  paymentInstructions: "Please quote the invoice number as your payment reference.",
  paymentTermsDays: 14,
};

const BUYER: BillingCustomer = {
  id: "cust_acme",
  name: "Acme Holdings Ltd",
  addressLine1: "10 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "EC1A 1BB",
  country: "United Kingdom",
  email: "ap@acme.test",
  companyNumber: "87654321",
  vatNumber: "GB987654321",
};

function makeVatInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    customer: BUYER.name,
    description: "Product design retainer for March 2026",
    amount: "1440.00",
    netAmount: "1200.00",
    taxAmount: "240.00",
    currency: "GBP",
    issueDate: "2026-03-01",
    dueDate: "2026-03-15",
    issuedAt: "2026-03-01T10:00:00Z",
    seller: SELLER,
    buyer: BUYER,
    sections: [
      {
        id: "sec_1",
        title: "Design & engineering",
        lines: [
          {
            id: "line_1",
            description: "Architecture workshop",
            quantity: "2",
            unit: "days",
            rate: "600.00",
            tax: {
              rateId: "gb-standard",
              code: "STD",
              name: "Standard rate (20%)",
              percentage: "20",
              treatment: "standard",
            },
          },
        ],
      },
    ],
    ...overrides,
  };
}

async function pdfText(buffer: Buffer): Promise<string> {
  const result = await extractText(new Uint8Array(buffer), { mergePages: true });
  return Array.isArray(result.text) ? result.text.join("\n") : result.text;
}

beforeEach(() => {
  mockGetPublicInvoice.mockReset();
  mockGetPublicCreditNote.mockReset();
});

describe("invoice and credit note PDF rendering", () => {
  it("renders a valid GBP VAT invoice PDF with exact figures, explicit ISO currency, bank details, and metadata", async () => {
    const record: IssuedInvoice = {
      number: "INV-0042",
      companyName: SELLER.name,
      invoice: makeVatInvoice(),
    };
    const rendered = await renderInvoicePdf(record);
    expect(rendered.filename).toBe("INV-0042.pdf");
    expect(rendered.buffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");

    const text = await pdfText(rendered.buffer);
    expect(text).toContain("INVOICE");
    expect(text).toContain("INV-0042");
    expect(text).toContain("North Street Studio Ltd");
    expect(text).toContain("VAT reg. GB123456789");
    expect(text).toContain("Co. reg. 12345678");
    expect(text).toContain("Acme Holdings Ltd");
    expect(text).toContain("VAT reg. GB987654321");
    expect(text).toContain("60-83-71");
    expect(text).toContain("GB29NWBK60161331926819");
    expect(text).toContain("Architecture workshop");
    expect(text).toContain("£1,200.00 GBP");
    expect(text).toContain("£240.00 GBP");
    expect(text).toContain("£1,440.00 GBP");
    expect(text).toContain("Please quote the invoice number as your payment reference.");
  });

  it("renders a valid credit note PDF with original invoice reference, reason, and negated totals", async () => {
    const creditNote: PublicCreditNote = {
      number: "CN-0007",
      originalInvoiceNumber: "INV-0042",
      originalIssueDate: "2026-03-01",
      issueDate: "2026-03-10",
      reason: "Duplicate billing adjustment",
      companyName: SELLER.name,
      invoice: makeVatInvoice(),
    };
    const rendered = await renderCreditNotePdf(creditNote);
    expect(rendered.filename).toBe("CN-0007.pdf");
    expect(rendered.buffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");

    const text = await pdfText(rendered.buffer);
    expect(text).toContain("CREDIT NOTE");
    expect(text).toContain("CN-0007");
    expect(text).toContain("INV-0042");
    expect(text).toContain("Duplicate billing adjustment");
    expect(text).toContain("-£1,200.00 GBP");
    expect(text).toContain("-£240.00 GBP");
    expect(text).toContain("-£1,440.00 GBP");
    expect(text).not.toContain("HOW TO PAY");
  });

  it("renders legacy untaxed, multi-rate VAT, and all-zero-rated VAT invoices consistently", async () => {
    // Legacy untaxed invoice without sections, seller, or buyer falls back to companyName/customer
    const legacyUntaxed: IssuedInvoice = {
      number: "INV-LEGACY",
      companyName: "Fallback Studio Ltd",
      invoice: {
        customer: "Fallback Client Ltd",
        description: "Legacy advisory work",
        amount: "500.00",
        currency: "GBP",
        issueDate: "2026-01-10",
        dueDate: "2026-01-24",
        issuedAt: "2026-01-10T09:00:00Z",
      },
    };
    const legacyText = await pdfText((await renderInvoicePdf(legacyUntaxed)).buffer);
    expect(legacyText).toContain("Fallback Studio Ltd");
    expect(legacyText).toContain("Fallback Client Ltd");
    expect(legacyText).toContain("£500.00 GBP");
    expect(legacyText).not.toContain("Subtotal (ex VAT)");

    // Multi-rate VAT invoice (20% standard + 5% reduced): Subtotal 1,500 + VAT 200 + 25 = Total 1,725
    const multiRate: IssuedInvoice = {
      number: "INV-MULTI",
      companyName: SELLER.name,
      invoice: makeVatInvoice({
        amount: "1725.00",
        netAmount: "1500.00",
        taxAmount: "225.00",
        sections: [
          {
            id: "sec_multi",
            title: "Mixed work",
            lines: [
              {
                id: "l1",
                description: "Standard consulting",
                quantity: "1",
                unit: "project",
                rate: "1000.00",
                tax: {
                  rateId: "gb-standard",
                  code: "STD",
                  name: "Standard rate (20%)",
                  percentage: "20",
                  treatment: "standard",
                },
              },
              {
                id: "l2",
                description: "Reduced-rate equipment",
                quantity: "1",
                unit: "item",
                rate: "500.00",
                tax: {
                  rateId: "gb-reduced",
                  code: "RED",
                  name: "Reduced rate (5%)",
                  percentage: "5",
                  treatment: "reduced",
                },
              },
            ],
          },
        ],
      }),
    };
    const multiText = await pdfText((await renderInvoicePdf(multiRate)).buffer);
    expect(multiText).toContain("£1,500.00 GBP");
    expect(multiText).toContain("Standard rate (20%)");
    expect(multiText).toContain("£200.00 GBP");
    expect(multiText).toContain("Reduced rate (5%)");
    expect(multiText).toContain("£25.00 GBP");
    expect(multiText).toContain("£1,725.00 GBP");

    // All-zero-rated VAT invoice prints explicit VAT £0.00 GBP
    const zeroRated: IssuedInvoice = {
      number: "INV-ZERO",
      companyName: SELLER.name,
      invoice: makeVatInvoice({
        amount: "400.00",
        netAmount: "400.00",
        taxAmount: "0.00",
        sections: [
          {
            id: "sec_zero",
            title: "Zero-rated export",
            lines: [
              {
                id: "lz1",
                description: "Export services",
                quantity: "1",
                unit: "month",
                rate: "400.00",
                tax: {
                  rateId: "gb-zero",
                  code: "ZERO",
                  name: "Zero rate (0%)",
                  percentage: "0",
                  treatment: "zero",
                },
              },
            ],
          },
        ],
      }),
    };
    const zeroText = await pdfText((await renderInvoicePdf(zeroRated)).buffer);
    expect(zeroText).toContain("Subtotal (ex VAT)");
    expect(zeroText).toContain("£0.00 GBP");
    expect(zeroText).toContain("£400.00 GBP");
  });

  it("formats 0-, 2-, and 3-decimal currencies with explicit ISO 4217 codes and no precision loss", async () => {
    expect(formatPdfMoney(createMoney(12345n, "JPY"))).toBe("¥12,345 JPY");
    expect(formatPdfMoney(createMoney(-12345n, "GBP"))).toBe("-£123.45 GBP");
    expect(formatPdfMoney(createMoney(12345n, "KWD"))).toBe("KWD 12.345");
    // Ambiguous narrow symbols ($ / kr) always carry their explicit 3-letter ISO currency code
    expect(formatPdfMoney(createMoney(120000n, "CAD"))).toBe("$1,200.00 CAD");
    expect(formatPdfMoney(createMoney(120000n, "AUD"))).toBe("$1,200.00 AUD");
    expect(formatPdfMoney(createMoney(120000n, "USD"))).toBe("$1,200.00 USD");
    expect(formatPdfMoney(createMoney(120000n, "SEK"))).toContain("SEK");
    // Non-WinAnsi narrow symbols fall back to ISO codes without duplicating the code
    expect(formatPdfMoney(createMoney(150000n, "INR"))).toBe("INR 1,500.00");
    expect(formatPdfMoney(createMoney(150000n, "PLN"))).toBe("PLN 1,500.00");
    // Exact formatting beyond Number.MAX_SAFE_INTEGER
    expect(formatPdfMoney(createMoney(90_071_992_547_409_931n, "GBP"))).toBe(
      "£900,719,925,474,099.31 GBP",
    );

    const cadInvoice: IssuedInvoice = {
      number: "INV-CAD-1",
      companyName: SELLER.name,
      invoice: makeVatInvoice({
        currency: "CAD",
        amount: "1200.00",
        netAmount: "1200.00",
        taxAmount: "0.00",
        sections: [
          {
            id: "sec_cad",
            title: "Advisory",
            lines: [
              {
                id: "l1",
                description: "Retainer",
                quantity: "1",
                unit: "month",
                rate: "1200.00",
              },
            ],
          },
        ],
      }),
    };
    const cadText = await pdfText((await renderInvoicePdf(cadInvoice)).buffer);
    expect(cadText).toContain("$1,200.00 CAD");

    const kwdInvoice: IssuedInvoice = {
      number: "INV-KWD-1",
      companyName: SELLER.name,
      invoice: makeVatInvoice({
        currency: "KWD",
        amount: "12.345",
        netAmount: "12.345",
        taxAmount: "0.000",
        sections: [
          {
            id: "sec_kwd",
            title: "Advisory",
            lines: [
              {
                id: "l1",
                description: "Retainer",
                quantity: "1",
                unit: "month",
                rate: "12.345",
              },
            ],
          },
        ],
      }),
    };
    const kwdText = await pdfText((await renderInvoicePdf(kwdInvoice)).buffer);
    expect(kwdText).toContain("KWD 12.345");
  });

  it("rejects unsafe or oversized logos and degrades gracefully to a logo-less PDF on corrupt image bytes", async () => {
    expect(safePdfLogoDataUrl("https://evil.example/logo.png")).toBeNull();
    expect(safePdfLogoDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBeNull();
    expect(safePdfLogoDataUrl("data:image/webp;base64,UklGRg==")).toBeNull();
    // Spoofed PNG and spoofed JPEG bytes are rejected by magic-byte checks
    expect(safePdfLogoDataUrl("data:image/png;base64,bm90LWEtcG5n")).toBeNull();
    expect(safePdfLogoDataUrl("data:image/jpeg;base64,bm90LWEtanBlZw==")).toBeNull();
    // Oversized data URLs (> 200,000 chars) are rejected
    expect(safePdfLogoDataUrl(`${VALID_PNG_DATA_URL}${"A".repeat(200_000)}`)).toBeNull();
    expect(safePdfLogoDataUrl(VALID_PNG_DATA_URL)).toBe(VALID_PNG_DATA_URL);
    expect(safePdfLogoDataUrl(VALID_JPEG_HEADER_DATA_URL)).toBe(VALID_JPEG_HEADER_DATA_URL);

    // Valid PNG magic header followed by truncated/corrupt body triggers PDFKit decode failure
    // and exercises the graceful logo-less fallback without throwing.
    const truncatedPng = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]).toString("base64")}`;
    expect(safePdfLogoDataUrl(truncatedPng)).toBe(truncatedPng);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const corruptLogoRecord: IssuedInvoice = {
        number: "INV-CORRUPT",
        companyName: SELLER.name,
        invoice: makeVatInvoice({
          seller: { ...SELLER, logoDataUrl: truncatedPng },
        }),
      };
      const rendered = await renderInvoicePdf(corruptLogoRecord);
      expect(rendered.buffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      const text = await pdfText(rendered.buffer);
      expect(text).toContain("INV-CORRUPT");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("sanitises filenames against header injection and emits private no-referrer PDF headers", () => {
    expect(safePdfFilename("invoice", "INV/2026 001")).toBe("INV-2026-001.pdf");
    expect(safePdfFilename("invoice", "../../etc/passwd")).toBe("etc-passwd.pdf");
    expect(safePdfFilename("invoice", 'INV"001\r\nX-Injected: 1')).toBe("INV-001-X-Injected-1.pdf");
    expect(safePdfFilename("credit-note", "///")).toBe("credit-note.pdf");

    const response = pdfDownloadResponse({
      buffer: Buffer.from("%PDF-1.4\n"),
      filename: 'INV"0042\r\nBad: header.pdf',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="INV-0042-Bad-header.pdf"',
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const inlineResponse = pdfDownloadResponse(
      { buffer: Buffer.from("%PDF-1.4\n"), filename: "INV-0042.pdf" },
      "inline",
    );
    expect(inlineResponse.headers.get("Content-Disposition")).toBe(
      'inline; filename="INV-0042.pdf"',
    );

    const token = "a".repeat(64);
    expect(publicInvoicePath(token)).toBe(`/invoice/${token}`);
    expect(publicInvoicePdfPath(token)).toBe(`/invoice/${token}/pdf`);
    expect(publicCreditNotePath(token)).toBe(`/credit-note/${token}`);
    expect(publicCreditNotePdfPath(token)).toBe(`/credit-note/${token}/pdf`);
  });

  it("serves PDF route handlers with 404 privacy headers and attachment/inline disposition handling", async () => {
    const token = "a".repeat(64);

    // Unknown / invalid / voided invoice token -> 404 with full privacy headers
    mockGetPublicInvoice.mockResolvedValueOnce(null);
    const missingInv = await getInvoicePdfRoute(
      new Request(`https://ambial.test/invoice/${token}/pdf`),
      { params: Promise.resolve({ token }) },
    );
    expect(missingInv.status).toBe(404);
    expect(missingInv.headers.get("Cache-Control")).toBe("private, no-store");
    expect(missingInv.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(missingInv.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(missingInv.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // Valid invoice token with unknown disposition value falls back safely to attachment
    const issued: IssuedInvoice = {
      number: "INV-0042",
      companyName: SELLER.name,
      invoice: makeVatInvoice(),
    };
    mockGetPublicInvoice.mockResolvedValueOnce(issued);
    const attInv = await getInvoicePdfRoute(
      new Request(`https://ambial.test/invoice/${token}/pdf?disposition=bogus`),
      { params: Promise.resolve({ token }) },
    );
    expect(attInv.status).toBe(200);
    expect(attInv.headers.get("Content-Type")).toBe("application/pdf");
    expect(attInv.headers.get("Content-Disposition")).toBe('attachment; filename="INV-0042.pdf"');

    // Valid credit note token with ?disposition=inline
    mockGetPublicCreditNote.mockResolvedValueOnce(null);
    const missingCn = await getCreditNotePdfRoute(
      new Request(`https://ambial.test/credit-note/${token}/pdf`),
      { params: Promise.resolve({ token }) },
    );
    expect(missingCn.status).toBe(404);
    expect(missingCn.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const creditNote: PublicCreditNote = {
      number: "CN-0007",
      originalInvoiceNumber: "INV-0042",
      originalIssueDate: "2026-03-01",
      issueDate: "2026-03-10",
      reason: "Overbilled",
      companyName: SELLER.name,
      invoice: makeVatInvoice(),
    };
    mockGetPublicCreditNote.mockResolvedValueOnce(creditNote);
    const inlineCn = await getCreditNotePdfRoute(
      new Request(`https://ambial.test/credit-note/${token}/pdf?disposition=inline`),
      { params: Promise.resolve({ token }) },
    );
    expect(inlineCn.status).toBe(200);
    expect(inlineCn.headers.get("Content-Disposition")).toBe('inline; filename="CN-0007.pdf"');
  });
});
