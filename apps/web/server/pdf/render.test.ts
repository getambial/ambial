import type { BillingCustomer, BillingParty, Invoice } from "@ambial/core/invoices";
import { createMoney } from "@ambial/core/money";
import { extractText } from "unpdf";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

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

describe("invoice and credit note PDF rendering", () => {
  it("renders a valid GBP VAT invoice PDF with exact figures, bank details, and seller/buyer metadata", async () => {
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
    expect(text).toContain("£1,200.00");
    expect(text).toContain("£240.00");
    expect(text).toContain("£1,440.00");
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
    expect(text).toContain("-£1,200.00");
    expect(text).toContain("-£240.00");
    expect(text).toContain("-£1,440.00");
    expect(text).not.toContain("HOW TO PAY");
  });

  it("formats 0-, 2-, and 3-decimal currencies and non-WinAnsi symbols without precision loss", async () => {
    expect(formatPdfMoney(createMoney(12345n, "JPY"))).toBe("¥12,345");
    expect(formatPdfMoney(createMoney(-12345n, "GBP"))).toBe("-£123.45");
    expect(formatPdfMoney(createMoney(12345n, "KWD"))).toBe("KWD 12.345");
    // Non-WinAnsi narrow symbols fall back to ISO codes for built-in Helvetica safety
    expect(formatPdfMoney(createMoney(150000n, "INR"))).toBe("INR 1,500.00");
    expect(formatPdfMoney(createMoney(150000n, "PLN"))).toBe("PLN 1,500.00");
    // Exact formatting beyond Number.MAX_SAFE_INTEGER
    expect(formatPdfMoney(createMoney(90_071_992_547_409_931n, "GBP"))).toBe(
      "£900,719,925,474,099.31",
    );

    const kwdInvoice: IssuedInvoice = {
      number: "INV-KWD-1",
      companyName: SELLER.name,
      invoice: makeVatInvoice({
        currency: "KWD",
        amount: "12.345",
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
    const rendered = await renderInvoicePdf(kwdInvoice);
    const text = await pdfText(rendered.buffer);
    expect(text).toContain("KWD 12.345");
  });

  it("rejects unsafe logo URLs and degrades gracefully to a logo-less PDF on corrupt image bytes", async () => {
    expect(safePdfLogoDataUrl("https://evil.example/logo.png")).toBeNull();
    expect(safePdfLogoDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBeNull();
    expect(safePdfLogoDataUrl("data:image/webp;base64,UklGRg==")).toBeNull();
    // Non-PNG bytes masquerading as image/png are rejected by magic-byte check
    expect(safePdfLogoDataUrl("data:image/png;base64,bm90LWEtcG5n")).toBeNull();
    expect(safePdfLogoDataUrl(VALID_PNG_DATA_URL)).toBe(VALID_PNG_DATA_URL);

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

  it("sanitises filenames and emits private no-referrer PDF download headers", () => {
    expect(safePdfFilename("invoice", "INV/2026 001")).toBe("INV-2026-001.pdf");
    expect(safePdfFilename("invoice", "../../etc/passwd")).toBe("etc-passwd.pdf");
    expect(safePdfFilename("credit-note", "///")).toBe("credit-note.pdf");

    const response = pdfDownloadResponse({
      buffer: Buffer.from("%PDF-1.4\n"),
      filename: "INV-0042.pdf",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="INV-0042.pdf"');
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
});
