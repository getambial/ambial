import type { Invoice } from "@ambial/core/invoices";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  renderChangeEmailConfirmationEmail,
  renderEmailVerificationEmail,
  renderPasswordResetEmail,
} from "./auth-templates";
import { assertSafeEmailUrl, renderEmail } from "./base-template";
import {
  getEmailAvailability,
  normalizeEmailAddress,
  parseFromHeader,
  resolveEmailConfig,
} from "./config";
import {
  buildPublicDocumentUrl,
  MAX_EMAIL_NOTE_LENGTH,
  normalizeEmailNote,
  renderCreditNoteEmail,
  renderInvoiceEmail,
  resolvePublicBaseUrl,
} from "./invoice-templates";
import {
  createEmailTransportFromEnv,
  createResendTransport,
  createSmtpTransport,
  EmailTransportError,
  sanitizeAttachmentFilename,
  sanitizeProviderError,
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

  it("rejects header injection including C1/Unicode line breaks and quotes RFC 5322 specials", () => {
    expect(normalizeEmailAddress("user@example.com\r\nBcc: evil@attacker.test")).toBeNull();
    expect(normalizeEmailAddress("user@example.com\u2028Bcc: evil@attacker.test")).toBeNull();
    expect(normalizeEmailAddress("user@example.com\u0085x")).toBeNull();
    expect(normalizeEmailAddress("a@example.com, b@example.com")).toBeNull();
    expect(parseFromHeader("Evil\nName <billing@example.com>")).toBeNull();
    expect(parseFromHeader('Evil "Quote" <billing@example.com>')).toBeNull();
    expect(parseFromHeader("Northbridge, Ltd <billing@example.com>")).toBe(
      '"Northbridge, Ltd" <billing@example.com>',
    );
    expect(parseFromHeader("Northbridge Ltd. <billing@example.com>")).toBe(
      '"Northbridge Ltd." <billing@example.com>',
    );
    expect(parseFromHeader("Acme (UK) Ltd <billing@example.com>")).toBe(
      '"Acme (UK) Ltd" <billing@example.com>',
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

describe("Resend and SMTP transports", () => {
  it("transmits Resend JSON payload with base64 PDF attachment and returns message ID", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const transport = createResendTransport(
      { from: "billing@northbridge.test", apiKey: "re_secret_key_12345" },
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

  it("redacts secrets and maps Resend auth, 422, and network/timeout errors safely", async () => {
    const secretKey = "re_live_SuperSecretToken98765";
    const authTransport = createResendTransport(
      { from: "billing@northbridge.test", apiKey: secretKey },
      async () =>
        new Response(JSON.stringify({ message: `Invalid key Bearer ${secretKey}` }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(
      authTransport.send({
        to: "accounts@harbour.test",
        subject: "Invoice INV-001",
        html: "<p>Hi</p>",
        text: "Hi",
      }),
    ).rejects.toMatchObject({
      code: "provider-error",
      message:
        "Email provider rejected the server credentials or sender address. Check the server email configuration.",
    });

    const validationTransport = createResendTransport(
      { from: "billing@northbridge.test", apiKey: secretKey },
      async () =>
        new Response(
          JSON.stringify({
            message: `Rejected via 10.0.1.42:587 for key ${secretKey}\r\nhttps://user:pass@relay.internal`,
          }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        ),
    );
    let err: unknown;
    try {
      await validationTransport.send({
        to: "accounts@harbour.test",
        subject: "Invoice INV-001",
        html: "<p>Hi</p>",
        text: "Hi",
      });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(EmailTransportError);
    if (!(err instanceof EmailTransportError)) throw new Error("Expected EmailTransportError");
    expect(err.message).not.toContain(secretKey);
    expect(err.message).not.toContain("10.0.1.42");
    expect(err.message).not.toContain("relay.internal");
    expect(err.message).not.toMatch(/[\r\n]/);

    const timeoutTransport = createResendTransport(
      { from: "billing@northbridge.test", apiKey: secretKey },
      async () => {
        const timeoutErr = new Error("The operation was aborted due to timeout");
        timeoutErr.name = "TimeoutError";
        throw timeoutErr;
      },
    );
    await expect(
      timeoutTransport.send({
        to: "accounts@harbour.test",
        subject: "Invoice INV-001",
        html: "<p>Hi</p>",
        text: "Hi",
      }),
    ).rejects.toMatchObject({
      code: "provider-error",
      message: "The email server timed out. Please try again.",
    });
  });

  it("closes SMTP transporter on both success and failure and scrubs SMTP secrets", async () => {
    const closeOk = vi.fn();
    const sendMailOk = vi.fn().mockResolvedValue({ messageId: "<smtp-1@relay.test>" });
    const smtpOk = createSmtpTransport(
      {
        from: "billing@northbridge.test",
        host: "smtp.internal.local",
        port: 587,
        secure: false,
        user: "relay-user",
        pass: "s3cr3t-pass!",
      },
      () => ({ sendMail: sendMailOk, close: closeOk }),
    );

    const result = await smtpOk.send({
      to: "accounts@harbour.test",
      subject: "Invoice INV-001",
      html: "<p>Hi</p>",
      text: "Hi",
    });
    expect(result).toEqual({ provider: "smtp", messageId: "<smtp-1@relay.test>" });
    expect(closeOk).toHaveBeenCalledTimes(1);

    const closeFail = vi.fn();
    const smtpFail = createSmtpTransport(
      {
        from: "billing@northbridge.test",
        host: "smtp.internal.local",
        port: 587,
        secure: false,
        user: "relay-user",
        pass: "s3cr3t-pass!",
      },
      () => ({
        sendMail: async () => {
          throw new Error(
            `550 Relay denied on smtp.internal.local for relay-user:s3cr3t-pass! (${Buffer.from("relay-user:s3cr3t-pass!").toString("base64")})`,
          );
        },
        close: closeFail,
      }),
    );

    let smtpErr: unknown;
    try {
      await smtpFail.send({
        to: "accounts@harbour.test",
        subject: "Invoice INV-001",
        html: "<p>Hi</p>",
        text: "Hi",
      });
    } catch (caught) {
      smtpErr = caught;
    }
    expect(closeFail).toHaveBeenCalledTimes(1);
    expect(smtpErr).toBeInstanceOf(EmailTransportError);
    if (!(smtpErr instanceof EmailTransportError)) throw new Error("Expected EmailTransportError");
    expect(smtpErr.message).not.toContain("smtp.internal.local");
    expect(smtpErr.message).not.toContain("relay-user");
    expect(smtpErr.message).not.toContain("s3cr3t-pass!");

    // Direct sanitizeProviderError strips control chars even on EmailTransportError.
    expect(sanitizeProviderError(new EmailTransportError("provider-error", "Bad\r\nheader"))).toBe(
      "Bad header",
    );
  });
});

describe("public base URL validation and invoice/credit-note email templates", () => {
  it("fails closed when AMBIAL_URL is missing in production, rejects credentials, and strips paths to origin", () => {
    expect(resolvePublicBaseUrl(undefined, "development")).toBe("http://localhost:3000");
    expect(() => resolvePublicBaseUrl(undefined, "production")).toThrow("AMBIAL_URL");
    expect(() => resolvePublicBaseUrl("ftp://books.example.com", "production")).toThrow("http");
    expect(() => resolvePublicBaseUrl("https://user:pass@books.example.com", "production")).toThrow(
      "credentials",
    );
    expect(buildPublicDocumentUrl("/invoice/abc", "https://books.example.com/ignored")).toBe(
      "https://books.example.com/invoice/abc",
    );
  });

  it("escapes HTML in dynamic fields, formats 0/2/3-decimal currencies with ISO codes, and scopes reply notice to valid seller email", () => {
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

    const jpyWithoutSellerEmail = renderInvoiceEmail({
      document: {
        number: "INV-2026-0043",
        companyName: "Northbridge Ltd",
        invoice: sampleInvoice({
          currency: "JPY",
          amount: "150000",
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

    expect(jpyWithoutSellerEmail.replyTo).toBeUndefined();
    expect(jpyWithoutSellerEmail.html).toContain("¥150,000 JPY");
    expect(jpyWithoutSellerEmail.html).not.toContain("Reply directly to this email.");
    expect(jpyWithoutSellerEmail.text).not.toContain("Reply directly to this email.");

    const kwd = renderInvoiceEmail({
      document: {
        number: "INV-2026-0044",
        companyName: "Northbridge Ltd",
        invoice: sampleInvoice({ currency: "KWD", amount: "12.345" }),
      },
      shareToken: "d".repeat(64),
      baseUrl: "https://books.example.com",
    });
    expect(kwd.html).toContain("KWD 12.345");
  });

  it("renders credit note emails with negated currency amount, omits whitespace-only reason, and enforces note limit", () => {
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

    const blankReason = renderCreditNoteEmail({
      creditNote: {
        number: "CN-2026-0002",
        originalInvoiceNumber: "INV-2026-0041",
        originalIssueDate: "2026-02-01",
        issueDate: "2026-02-14",
        reason: "   \n  ",
        companyName: "Northbridge Ltd",
        invoice: sampleInvoice({ currency: "GBP", amount: "100.00" }),
      },
      shareToken: "e".repeat(64),
      baseUrl: "https://books.example.com",
    });
    expect(blankReason.html).not.toContain(">Reason<");
    expect(blankReason.text).not.toContain("Reason:");

    expect(() => normalizeEmailNote("x".repeat(MAX_EMAIL_NOTE_LENGTH + 1))).toThrow(
      `${MAX_EMAIL_NOTE_LENGTH}`,
    );
  });
});

describe("shared base email template and auth email templates", () => {
  it("validates URLs, escapes dynamic fields, and produces matching HTML and plain text", () => {
    expect(() => assertSafeEmailUrl("javascript:alert(1)")).toThrow("http or https");
    expect(() => assertSafeEmailUrl("https://user:pass@example.com/reset")).toThrow("credentials");
    expect(() =>
      renderEmail({
        subject: "   \r\n  ",
        heading: "Hello",
        footer: "Sent by Ambial",
      }),
    ).toThrow("subject");

    const rendered = renderEmail({
      subject: "Notice\r\nfor <Admin>",
      preheader: "Preview <text>",
      brandName: "Ambial",
      eyebrow: "Security",
      heading: "Action required",
      intro: "Review <details> below.",
      blocks: [
        { type: "callout", text: "Note <script>x</script>" },
        { type: "details", rows: [{ label: "Account", value: "a&b@example.com" }] },
        {
          type: "button",
          label: "Continue",
          href: "https://books.example.com/app/verify-email?token=abc&kind=verification",
          showFallbackUrl: true,
        },
        { type: "divider" },
        { type: "paragraph", text: "Extra info", muted: true },
      ],
      footer: "Sent by Ambial",
      footerNote: "Ignore if unexpected.",
    });

    expect(rendered.subject).toBe("Notice for <Admin>");
    expect(rendered.html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(rendered.html).not.toContain("<script>");
    expect(rendered.html).toContain("Preview &lt;text&gt;");
    expect(rendered.html).toContain("Or copy and paste this link into your browser:");
    expect(rendered.html).toContain("token=abc&amp;kind=verification");
    expect(rendered.text).toContain("Account: a&b@example.com");
    expect(rendered.text).toContain(
      "Continue: https://books.example.com/app/verify-email?token=abc&kind=verification",
    );
    expect(rendered.text).toContain("Ignore if unexpected.");
  });

  it("renders password reset, verification, and email change templates with escaping and fallback URLs", () => {
    const reset = renderPasswordResetEmail({
      name: "Sam <Founder>",
      url: "https://books.example.com/app/api/auth/reset-password/tok123?callbackURL=%2Fapp%2Freset-password",
    });
    expect(reset.subject).toBe("Reset your Ambial password");
    expect(reset.html).toContain("Hello Sam &lt;Founder&gt;,");
    expect(reset.html).toContain("Reset password");
    expect(reset.html).toContain("tok123");
    expect(reset.text).toContain("expires in 1 hour");

    const verify = renderEmailVerificationEmail({
      name: "",
      url: "https://books.example.com/app/api/auth/verify-email?token=ver123",
    });
    expect(verify.subject).toBe("Verify your Ambial email address");
    expect(verify.html).toContain("Hello, please confirm");
    expect(verify.text).toContain("ver123");

    const change = renderChangeEmailConfirmationEmail({
      name: "Alex",
      currentEmail: "old@example.com",
      newEmail: "new@example.com",
      url: "https://books.example.com/app/api/auth/verify-email?token=chg123",
    });
    expect(change.subject).toBe("Confirm your Ambial email change");
    expect(change.html).toContain("old@example.com");
    expect(change.html).toContain("new@example.com");
    expect(change.text).toContain("Current email: old@example.com");
    expect(change.text).toContain("New email: new@example.com");
  });
});
