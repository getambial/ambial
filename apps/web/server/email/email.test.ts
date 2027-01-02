import type { Invoice } from "@ambial/core/invoices";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  getEmailAvailability,
  normalizeEmailAddress,
  parseFromHeader,
  resolveEmailConfig,
} from "./config";
import {
  MAX_EMAIL_NOTE_LENGTH,
  normalizeEmailNote,
  renderCreditNoteEmail,
  renderInvoiceEmail,
} from "./invoice-templates";
import {
  createEmailTransportFromEnv,
  createResendTransport,
  EmailTransportError,
  sanitizeAttachmentFilename,
  validateEmailMessage,
} from "./transport";

function sampleInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    customer: "Harbour Fintech Ltd",
    description: "March product retainer",
    amount: "5400.00",
    netAmount: "4500.00",
    taxAmount: "900.00",
    currency: "GBP",
    issueDate: "2026-03-01",
    dueDate: "2026-03-31",
    issuedAt: "2026-03-01T10:00:00.000Z",
    seller: {
      name: "Northbridge <Digital> Ltd",
      email: "billing@northbridge.test",
      addressLine1: "48 Redchurch Street",
      addressLine2: "",
      city: "London",
      postalCode: "E2 7DP",
      country: "United Kingdom",
    },
    buyer: {
      id: "buyer-1",
      name: "Harbour & Co <UK>",
      email: "accounts@harbour.test",
      addressLine1: "15 Bishopsgate",
      addressLine2: "",
      city: "London",
      postalCode: "EC2N 3AR",
      country: "United Kingdom",
    },
    ...overrides,
  };
}

describe("email configuration and header validation", () => {
  it("reports unconfigured when required env vars are absent or invalid", () => {
    expect(resolveEmailConfig({})).toEqual({ configured: false, reason: "missing-from" });
    expect(getEmailAvailability({})).toEqual({ configured: false, provider: null });
    expect(
      resolveEmailConfig({
        AMBIAL_EMAIL_FROM: "not-an-email",
        AMBIAL_RESEND_API_KEY: "re_test_123",
      }),
    ).toEqual({ configured: false, reason: "invalid-from" });
    expect(
      resolveEmailConfig({
        AMBIAL_EMAIL_FROM: "billing@example.com",
      }),
    ).toEqual({ configured: false, reason: "missing-provider" });
    expect(
      resolveEmailConfig({
        AMBIAL_EMAIL_FROM: "billing@example.com",
        AMBIAL_EMAIL_PROVIDER: "postmark",
        AMBIAL_RESEND_API_KEY: "re_test_123",
      }),
    ).toEqual({ configured: false, reason: "invalid-provider" });
    expect(
      resolveEmailConfig({
        AMBIAL_EMAIL_FROM: "billing@example.com",
        AMBIAL_SMTP_HOST: "smtp.example.com",
        AMBIAL_SMTP_PORT: "99999",
      }),
    ).toEqual({ configured: false, reason: "invalid-smtp-port" });
  });

  it("rejects header injection across From, To, Reply-To and Subject", () => {
    expect(normalizeEmailAddress("user@example.com\r\nBcc: evil@attacker.test")).toBeNull();
    expect(normalizeEmailAddress("a@example.com, b@example.com")).toBeNull();
    expect(parseFromHeader("Evil\nName <billing@example.com>")).toBeNull();
    expect(parseFromHeader('Evil "Quote" <billing@example.com>')).toBeNull();
    expect(parseFromHeader("Northbridge, Ltd <billing@example.com>")).toBe(
      '"Northbridge, Ltd" <billing@example.com>',
    );

    expect(() =>
      validateEmailMessage({
        to: "ok@example.com",
        subject: "Invoice\r\nBcc: evil@attacker.test",
        html: "<p>hi</p>",
        text: "hi",
      }),
    ).toThrow(EmailTransportError);
  });

  it("resolves Resend, SMTP defaults, port 465 TLS, and explicit provider override", () => {
    const both = {
      AMBIAL_EMAIL_FROM: "Northbridge <billing@example.com>",
      AMBIAL_RESEND_API_KEY: "re_live_123",
      AMBIAL_SMTP_HOST: "smtp.example.com",
      AMBIAL_SMTP_PORT: "465",
      AMBIAL_SMTP_USER: "smtp-user",
      AMBIAL_SMTP_PASS: "smtp-pass",
    };
    expect(resolveEmailConfig(both)).toMatchObject({
      configured: true,
      provider: "resend",
      from: "Northbridge <billing@example.com>",
    });
    expect(resolveEmailConfig({ ...both, AMBIAL_EMAIL_PROVIDER: "smtp" })).toEqual({
      configured: true,
      provider: "smtp",
      from: "Northbridge <billing@example.com>",
      host: "smtp.example.com",
      port: 465,
      secure: true,
      user: "smtp-user",
      pass: "smtp-pass",
    });
    expect(() => createEmailTransportFromEnv({})).toThrow(EmailTransportError);
  });
});

describe("Resend transport", () => {
  it("transmits JSON payload with base64 PDF attachment and returns message ID", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const transport = createResendTransport(
      { from: "billing@northbridge.test", apiKey: "re_secret_key" },
      async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response(JSON.stringify({ id: "re_msg_99" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );

    const result = await transport.send({
      to: "accounts@harbour.test",
      replyTo: "billing@northbridge.test",
      subject: "Invoice INV-001 from Northbridge",
      html: "<p>Invoice</p>",
      text: "Invoice",
      attachments: [
        {
          filename: '../INV "001".pdf',
          content: Buffer.from("%PDF-1.7 test"),
          contentType: "application/pdf",
        },
      ],
    });

    expect(result).toEqual({ provider: "resend", messageId: "re_msg_99" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.resend.com/emails");
    const parsedBody = JSON.parse(String(calls[0]?.init?.body));
    expect(parsedBody).toMatchObject({
      from: "billing@northbridge.test",
      to: ["accounts@harbour.test"],
      reply_to: "billing@northbridge.test",
      subject: "Invoice INV-001 from Northbridge",
      attachments: [
        {
          filename: sanitizeAttachmentFilename('../INV "001".pdf'),
          content: Buffer.from("%PDF-1.7 test").toString("base64"),
        },
      ],
    });
  });

  it("maps provider rejections into sanitized EmailTransportError without leaking secrets", async () => {
    const transport = createResendTransport(
      { from: "billing@northbridge.test", apiKey: "re_secret_key" },
      async () =>
        new Response(JSON.stringify({ message: "Domain not verified\r\nfor sender" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    );

    await expect(
      transport.send({
        to: "accounts@harbour.test",
        subject: "Invoice INV-001",
        html: "<p>Hi</p>",
        text: "Hi",
      }),
    ).rejects.toMatchObject({
      code: "provider-error",
      message: "Resend rejected the message: Domain not verified for sender",
    });
  });
});

describe("invoice and credit note email templates", () => {
  it("escapes HTML in dynamic fields, formats explicit ISO currency, and includes reply notice only with valid seller email", () => {
    const rendered = renderInvoiceEmail({
      document: {
        number: "INV-2026-0042",
        companyName: "Northbridge <Digital> Ltd",
        invoice: sampleInvoice(),
      },
      shareToken: "a".repeat(64),
      note: "Please see <script>alert(1)</script>\nThanks!",
      baseUrl: "https://books.example.com",
    });

    expect(rendered.subject).toBe("Invoice INV-2026-0042 from Northbridge <Digital> Ltd");
    expect(rendered.replyTo).toBe("billing@northbridge.test");
    expect(rendered.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(rendered.html).not.toContain("<script>");
    expect(rendered.html).toContain("£5,400.00 GBP");
    expect(rendered.html).toContain(`https://books.example.com/invoice/${"a".repeat(64)}`);
    expect(rendered.html).toContain("Reply directly to this email.");
    expect(rendered.text).toContain("Amount due: £5,400.00 GBP");

    const withoutSellerEmail = renderInvoiceEmail({
      document: {
        number: "INV-2026-0043",
        companyName: "Northbridge Ltd",
        invoice: sampleInvoice({
          currency: "KWD",
          amount: "12.345",
          seller: {
            name: "Northbridge Ltd",
            email: "",
            addressLine1: "1 High St",
            addressLine2: "",
            city: "London",
            postalCode: "E1 1AA",
            country: "United Kingdom",
          },
        }),
      },
      shareToken: "b".repeat(64),
      baseUrl: "https://books.example.com",
    });

    expect(withoutSellerEmail.replyTo).toBeUndefined();
    expect(withoutSellerEmail.html).toContain("KWD 12.345");
    expect(withoutSellerEmail.html).not.toContain("Reply directly to this email.");
    expect(withoutSellerEmail.text).not.toContain("Reply directly to this email.");
  });

  it("renders credit note emails with negated currency amount, original invoice ref, and note validation", () => {
    const rendered = renderCreditNoteEmail({
      creditNote: {
        number: "CN-2026-0001",
        originalInvoiceNumber: "INV-2026-0041",
        originalIssueDate: "2026-02-01",
        issueDate: "2026-02-14",
        reason: "Scope reduced <approved>",
        companyName: "Northbridge Ltd",
        invoice: sampleInvoice({ currency: "CAD", amount: "1200.00" }),
      },
      shareToken: "c".repeat(64),
      baseUrl: "https://books.example.com",
    });

    expect(rendered.subject).toBe("Credit note CN-2026-0001 from Northbridge <Digital> Ltd");
    expect(rendered.html).toContain("-$1,200.00 CAD");
    expect(rendered.html).toContain("INV-2026-0041");
    expect(rendered.html).toContain("Scope reduced &lt;approved&gt;");
    expect(rendered.html).toContain(`https://books.example.com/credit-note/${"c".repeat(64)}`);
    expect(rendered.text).toContain("Total credit: -$1,200.00 CAD");

    expect(() => normalizeEmailNote("x".repeat(MAX_EMAIL_NOTE_LENGTH + 1))).toThrow(
      `${MAX_EMAIL_NOTE_LENGTH}`,
    );
  });
});
