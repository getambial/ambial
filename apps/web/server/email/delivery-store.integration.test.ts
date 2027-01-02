import { randomUUID } from "node:crypto";
import type { InvoiceTerms } from "@ambial/core/invoices";
import { ukVatRates } from "@ambial/countries/gb";
import { Pool } from "pg";
import { extractText } from "unpdf";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toInvoiceLineTax } from "../../lib/vat";
import { migrate } from "../../scripts/migrate.mjs";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { invoiceStore } from "../invoice-store";
import { InvoiceEmailError, invoiceEmailDeliveryStore } from "./delivery-store";
import { type EmailMessage, type EmailTransport, EmailTransportError } from "./transport";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbProfile = { countryCode: "GB", businessType: "uk-ltd" } as const;

const ukSeller = {
  name: "Northbridge Studio Ltd",
  email: "accounts@northbridge.test",
  addressLine1: "10 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
  vatNumber: "GB364698938",
};

const ukBuyer = {
  id: "buyer-uk",
  name: "Harbour Client Ltd",
  email: "ap@harbour.test",
  addressLine1: "20 Client Lane",
  addressLine2: "",
  city: "Manchester",
  postalCode: "M1 1AE",
  country: "United Kingdom",
};

describe.skipIf(!databaseUrl)("invoice email delivery store (PostgreSQL)", () => {
  const schema = `email_delivery_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const settings = categoryStore(database);
  const invoices = invoiceStore(database);
  const deliveries = invoiceEmailDeliveryStore(database);

  const owner = randomUUID();
  const viewer = randomUUID();
  const outsider = randomUUID();
  let companyId: string;
  let otherCompanyId: string;

  const std20 = toInvoiceLineTax(ukVatRates.standard20);

  function draftTerms(description: string): InvoiceTerms {
    return {
      customer: ukBuyer.name,
      description,
      amount: "1200.00",
      netAmount: "1000.00",
      taxAmount: "200.00",
      currency: "GBP",
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
      seller: ukSeller,
      buyer: ukBuyer,
      sections: [
        {
          id: "sec-1",
          title: "Services",
          lines: [
            {
              id: "line-1",
              description: "Consulting sprint",
              quantity: "2",
              unit: "days",
              rate: "500.00",
              tax: std20,
            },
          ],
        },
      ],
    };
  }

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Owner User', 'owner@email.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
              ($2, 'Viewer User', 'viewer@email.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
              ($3, 'Outsider User', 'outsider@email.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [owner, viewer, outsider],
    );
    companyId = (await companies.createCompany(owner, "Northbridge Studio Ltd", gbProfile)).id;
    otherCompanyId = (await companies.createCompany(outsider, "Other Co Ltd", gbProfile)).id;
    await database.query(
      "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'viewer')",
      [companyId, viewer],
    );
    await settings.saveCompanySettings(owner, companyId, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
      seller: ukSeller,
    });
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("sends issued invoice and credit note emails with real PDFs, records failures, and enforces auth, state, and rate limits", async () => {
    const sentMessages: EmailMessage[] = [];
    const okTransport: EmailTransport = {
      provider: "resend",
      async send(message) {
        sentMessages.push(message);
        return { provider: "resend", messageId: `msg_${sentMessages.length}` };
      },
    };
    const failingTransport: EmailTransport = {
      provider: "smtp",
      async send() {
        throw new EmailTransportError("provider-error", "SMTP connection refused");
      },
    };

    const draft = await invoices.createDraft(owner, companyId, draftTerms("April retainer"));

    // 1. Draft invoices cannot be emailed.
    await expect(
      deliveries.sendInvoiceDocument(
        owner,
        companyId,
        { invoiceId: draft.id, documentKind: "invoice", recipientEmail: "ap@harbour.test" },
        { transport: okTransport, baseUrl: "https://books.example.test" },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Issue the invoice.
    const issued = await invoices.issue(owner, companyId, draft.id, draft.version, draft.invoice);
    expect(issued.number).toBeTruthy();

    // 2. Non-members and viewer role are rejected before sending.
    await expect(
      deliveries.sendInvoiceDocument(
        outsider,
        companyId,
        { invoiceId: issued.id, documentKind: "invoice", recipientEmail: "ap@harbour.test" },
        { transport: okTransport },
      ),
    ).rejects.toMatchObject({ code: "not-found" });

    await expect(
      deliveries.sendInvoiceDocument(
        viewer,
        companyId,
        { invoiceId: issued.id, documentKind: "invoice", recipientEmail: "ap@harbour.test" },
        { transport: okTransport },
      ),
    ).rejects.toMatchObject({ code: "validation" });
    expect(sentMessages).toHaveLength(0);

    // 3. Cannot send credit note before one is issued.
    await expect(
      deliveries.sendInvoiceDocument(
        owner,
        companyId,
        { invoiceId: issued.id, documentKind: "credit_note", recipientEmail: "ap@harbour.test" },
        { transport: okTransport },
      ),
    ).rejects.toBeInstanceOf(InvoiceEmailError);

    // 4. Send the issued invoice with a real PDF attachment and personal note.
    const invoiceOutcome = await deliveries.sendInvoiceDocument(
      owner,
      companyId,
      {
        invoiceId: issued.id,
        documentKind: "invoice",
        recipientEmail: "ap@harbour.test",
        note: "Please settle by bank transfer.",
      },
      { transport: okTransport, baseUrl: "https://books.example.test" },
    );

    expect(invoiceOutcome.error).toBeUndefined();
    expect(invoiceOutcome.delivery).toMatchObject({
      invoiceId: issued.id,
      creditNoteId: null,
      documentKind: "invoice",
      documentNumber: issued.number,
      recipientEmail: "ap@harbour.test",
      messageNote: "Please settle by bank transfer.",
      status: "sent",
      provider: "resend",
      sentByName: "Owner User",
    });

    expect(sentMessages).toHaveLength(1);
    const invAttachment = sentMessages[0]?.attachments?.[0];
    if (!invAttachment) throw new Error("Expected invoice PDF attachment");
    expect(invAttachment.filename).toBe(`${issued.number}.pdf`);
    expect(invAttachment.content.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    const invPdfText = (
      await extractText(new Uint8Array(invAttachment.content), { mergePages: true })
    ).text;
    expect(invPdfText).toContain(issued.number);
    expect(invPdfText).toContain("£1,200.00 GBP");

    // 5. Provider failure persists a failed audit row and returns { delivery, error }.
    const failedOutcome = await deliveries.sendInvoiceDocument(
      owner,
      companyId,
      {
        invoiceId: issued.id,
        documentKind: "invoice",
        recipientEmail: "bounce@harbour.test",
      },
      { transport: failingTransport, baseUrl: "https://books.example.test" },
    );
    expect(failedOutcome.error).toBe("SMTP connection refused");
    expect(failedOutcome.delivery).toMatchObject({
      status: "failed",
      provider: "smtp",
      errorMessage: "SMTP connection refused",
      recipientEmail: "bounce@harbour.test",
    });

    // 6. Issue a credit note and email it with the generated credit note PDF.
    const credited = await invoices.issueCreditNote(owner, companyId, issued.id, issued.version, {
      issueDate: "2026-04-12",
      reason: "Cancelled sprint",
    });
    const creditNote = credited.creditNote;
    if (!creditNote) throw new Error("Expected credit note");

    const cnOutcome = await deliveries.sendInvoiceDocument(
      owner,
      companyId,
      {
        invoiceId: issued.id,
        documentKind: "credit_note",
        recipientEmail: "ap@harbour.test",
      },
      { transport: okTransport, baseUrl: "https://books.example.test" },
    );
    expect(cnOutcome.error).toBeUndefined();
    expect(cnOutcome.delivery).toMatchObject({
      invoiceId: issued.id,
      creditNoteId: creditNote.id,
      documentKind: "credit_note",
      documentNumber: creditNote.number,
      status: "sent",
    });

    const cnAttachment = sentMessages[1]?.attachments?.[0];
    if (!cnAttachment) throw new Error("Expected credit note PDF attachment");
    expect(cnAttachment.filename).toBe(`${creditNote.number}.pdf`);
    const cnPdfText = (
      await extractText(new Uint8Array(cnAttachment.content), { mergePages: true })
    ).text;
    expect(cnPdfText).toContain("CREDIT NOTE");
    expect(cnPdfText).toContain(creditNote.number);

    // 7. Rate limit enforces maxPerDay cleanly.
    await expect(
      deliveries.sendInvoiceDocument(
        owner,
        companyId,
        { invoiceId: issued.id, documentKind: "invoice", recipientEmail: "ap@harbour.test" },
        { transport: okTransport, maxPerDay: 3 },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // 8. History lists all 3 deliveries newest-first and stays isolated from other companies.
    const history = await deliveries.listForInvoice(owner, companyId, issued.id);
    expect(history).toHaveLength(3);
    expect(history[0]?.id).toBe(cnOutcome.delivery.id);
    expect(history[1]?.id).toBe(failedOutcome.delivery.id);
    expect(history[2]?.id).toBe(invoiceOutcome.delivery.id);

    // Viewer can read delivery history even though they cannot send.
    const viewerHistory = await deliveries.listForInvoice(viewer, companyId, issued.id);
    expect(viewerHistory).toHaveLength(3);

    // Cross-company isolation.
    const otherHistory = await deliveries.listForInvoice(outsider, otherCompanyId, issued.id);
    expect(otherHistory).toEqual([]);

    // 9. Emailing an invoice before voiding preserves historical delivery after void while blocking new sends.
    const voidDraft = await invoices.createDraft(owner, companyId, draftTerms("Mistake invoice"));
    const voidIssued = await invoices.issue(
      owner,
      companyId,
      voidDraft.id,
      voidDraft.version,
      voidDraft.invoice,
    );
    const preVoidSend = await deliveries.sendInvoiceDocument(
      owner,
      companyId,
      { invoiceId: voidIssued.id, documentKind: "invoice", recipientEmail: "ap@harbour.test" },
      { transport: okTransport, baseUrl: "https://books.example.test" },
    );
    expect(preVoidSend.delivery.status).toBe("sent");

    await invoices.voidInvoice(owner, companyId, voidIssued.id, voidIssued.version, "Duplicate");
    await expect(
      deliveries.sendInvoiceDocument(
        owner,
        companyId,
        { invoiceId: voidIssued.id, documentKind: "invoice", recipientEmail: "ap@harbour.test" },
        { transport: okTransport, baseUrl: "https://books.example.test" },
      ),
    ).rejects.toMatchObject({ code: "validation" });
    const voidHistory = await deliveries.listForInvoice(owner, companyId, voidIssued.id);
    expect(voidHistory).toHaveLength(1);
    expect(voidHistory[0]?.id).toBe(preVoidSend.delivery.id);

    // 10. Concurrent sends cannot bypass the 24-hour rate limit (atomic invoice FOR UPDATE + slot reservation).
    const raceDraft = await invoices.createDraft(owner, companyId, draftTerms("Concurrency test"));
    const raceIssued = await invoices.issue(
      owner,
      companyId,
      raceDraft.id,
      raceDraft.version,
      raceDraft.invoice,
    );
    let raceSentCount = 0;
    const slowTransport: EmailTransport = {
      provider: "resend",
      async send() {
        await new Promise((resolve) => setTimeout(resolve, 40));
        raceSentCount += 1;
        return { provider: "resend", messageId: `race_${raceSentCount}` };
      },
    };
    const raceResults = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        deliveries.sendInvoiceDocument(
          owner,
          companyId,
          { invoiceId: raceIssued.id, documentKind: "invoice", recipientEmail: "ap@harbour.test" },
          { transport: slowTransport, baseUrl: "https://books.example.test", maxPerDay: 2 },
        ),
      ),
    );
    const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
    const rejected = raceResults.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    expect(raceSentCount).toBe(2);

    // 11. Untyped/malformed server-action inputs are rejected cleanly.
    await expect(
      deliveries.sendInvoiceDocument(
        owner,
        companyId,
        null as unknown as Parameters<typeof deliveries.sendInvoiceDocument>[2],
        { transport: okTransport },
      ),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      deliveries.sendInvoiceDocument(
        owner,
        companyId,
        {
          invoiceId: 123 as unknown as string,
          documentKind: "invoice",
          recipientEmail: "ap@harbour.test",
        },
        { transport: okTransport },
      ),
    ).rejects.toMatchObject({ code: "validation" });
  }, 20_000);
});
