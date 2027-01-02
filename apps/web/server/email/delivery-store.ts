import "server-only";

import { randomUUID } from "node:crypto";
import type { Invoice } from "@ambial/core/invoices";
import type { Currency } from "@ambial/core/money";
import type { Pool } from "pg";
import { t } from "@/i18n/server";
import type {
  InvoiceEmailDeliveryRecord,
  InvoiceEmailDocumentKind,
  IssuedInvoice,
  PublicCreditNote,
} from "@/lib/invoices";
import { companyReadOnly, companyWrite } from "@/server/company-transaction";
import { renderCreditNotePdf, renderInvoicePdf } from "@/server/pdf/render";
import { StoreError } from "@/server/store-error";
import { type EmailProviderKind, normalizeEmailAddress } from "./config";
import { normalizeEmailNote, renderCreditNoteEmail, renderInvoiceEmail } from "./invoice-templates";
import {
  createEmailTransportFromEnv,
  type EmailTransport,
  EmailTransportError,
  sanitizeProviderError,
} from "./transport";

const DEFAULT_MAX_EMAILS_PER_INVOICE_PER_DAY = 20;

export class InvoiceEmailError extends StoreError {}

type DeliveryRow = {
  id: string;
  invoice_id: string;
  credit_note_id: string | null;
  document_kind: InvoiceEmailDocumentKind;
  document_number: string;
  recipient_email: string;
  subject: string;
  message_note: string | null;
  status: "sent" | "failed";
  provider: EmailProviderKind;
  error_message: string | null;
  sent_by_name: string;
  sent_at: Date;
};

function toDeliveryRecord(row: DeliveryRow): InvoiceEmailDeliveryRecord {
  return {
    id: row.id,
    invoiceId: row.invoice_id,
    creditNoteId: row.credit_note_id,
    documentKind: row.document_kind,
    documentNumber: row.document_number,
    recipientEmail: row.recipient_email,
    subject: row.subject,
    messageNote: row.message_note,
    status: row.status,
    provider: row.provider,
    errorMessage: row.error_message,
    sentByName: row.sent_by_name,
    sentAt: row.sent_at.toISOString(),
  };
}

export type SendInvoiceDocumentInput = {
  invoiceId: string;
  documentKind: InvoiceEmailDocumentKind;
  recipientEmail: string;
  note?: string | null;
};

export type SendInvoiceDocumentOptions = {
  transport?: EmailTransport;
  baseUrl?: string;
  maxPerDay?: number;
};

export type SendInvoiceDocumentOutcome = {
  delivery: InvoiceEmailDeliveryRecord;
  error?: string;
};

export function invoiceEmailDeliveryStore(database: Pool) {
  const unavailable = () => new InvoiceEmailError("not-found", t("server.companyUnavailable"));
  const forbidden = () => new InvoiceEmailError("validation", t("server.insufficientPermission"));
  const write = companyWrite(database, unavailable, forbidden);
  const readOnly = companyReadOnly(database, unavailable);

  return {
    async listForInvoice(
      userId: string,
      companyId: string,
      invoiceId: string,
    ): Promise<InvoiceEmailDeliveryRecord[]> {
      return readOnly(userId, companyId, async (client) => {
        const result = await client.query<DeliveryRow>(
          `SELECT d.id, d.invoice_id, d.credit_note_id, d.document_kind, d.document_number,
                  d.recipient_email, d.subject, d.message_note, d.status, d.provider,
                  d.error_message, coalesce(u.name, '') AS sent_by_name, d.sent_at
           FROM invoice_email_delivery d
           LEFT JOIN "user" u ON u.id = d.sent_by
           WHERE d.company_id = $1 AND d.invoice_id = $2
           ORDER BY d.sent_at DESC, d.id DESC
           LIMIT 50`,
          [companyId, invoiceId],
        );
        return result.rows.map(toDeliveryRecord);
      });
    },

    async sendInvoiceDocument(
      userId: string,
      companyId: string,
      input: SendInvoiceDocumentInput,
      options?: SendInvoiceDocumentOptions,
    ): Promise<SendInvoiceDocumentOutcome> {
      if (input.documentKind !== "invoice" && input.documentKind !== "credit_note") {
        throw new InvoiceEmailError("validation", "Choose an invoice or credit note to send.");
      }

      const recipientEmail =
        typeof input.recipientEmail === "string"
          ? normalizeEmailAddress(input.recipientEmail)
          : null;
      if (!recipientEmail) {
        throw new InvoiceEmailError("validation", "Enter a valid recipient email address.");
      }

      let note: string | null;
      try {
        if (input.note !== undefined && input.note !== null && typeof input.note !== "string") {
          throw new Error("Personal note must be text.");
        }
        note = normalizeEmailNote(input.note);
      } catch (error) {
        throw new InvoiceEmailError(
          "validation",
          error instanceof Error ? error.message : "Personal note is too long.",
        );
      }

      let transport: EmailTransport;
      try {
        transport = options?.transport ?? createEmailTransportFromEnv();
      } catch (error) {
        if (error instanceof EmailTransportError) {
          throw new InvoiceEmailError("validation", error.message);
        }
        throw error;
      }

      const maxPerDay = options?.maxPerDay ?? DEFAULT_MAX_EMAILS_PER_INVOICE_PER_DAY;

      // Phase 1: Verify membership, role permission, document state, and rate limit inside a short transaction.
      const prepared = await write(userId, companyId, "invoices.write", async (client) => {
        const invResult = await client.query<{
          id: string;
          number: string | null;
          share_token: string | null;
          currency: Currency;
          terms: Invoice;
          company_name: string;
          is_voided: boolean;
          cn_id: string | null;
          cn_number: string | null;
          cn_share_token: string | null;
          cn_issue_date: string | null;
          cn_reason: string | null;
          cn_currency: Currency | null;
          cn_terms: Invoice | null;
        }>(
          `SELECT i.id, i.number, i.share_token, i.currency, i.terms, c.name AS company_name,
                  EXISTS (
                    SELECT 1 FROM invoice_void v
                    WHERE v.company_id = i.company_id AND v.invoice_id = i.id
                  ) AS is_voided,
                  cn.id AS cn_id, cn.number AS cn_number, cn.share_token AS cn_share_token,
                  cn.issue_date::text AS cn_issue_date, cn.reason AS cn_reason,
                  cn.currency AS cn_currency, cn.terms AS cn_terms
           FROM invoice i
           JOIN company c ON c.id = i.company_id
           LEFT JOIN invoice_credit_note cn
             ON cn.company_id = i.company_id AND cn.invoice_id = i.id
           WHERE i.company_id = $1 AND i.id = $2`,
          [companyId, input.invoiceId],
        );

        const row = invResult.rows[0];
        if (!row) {
          throw new InvoiceEmailError("not-found", t("server.invoiceUnavailable"));
        }
        if (!row.number || !row.share_token) {
          throw new InvoiceEmailError(
            "validation",
            "Issue the invoice before sending it by email.",
          );
        }
        if (row.is_voided) {
          throw new InvoiceEmailError("validation", "Voided invoices cannot be sent by email.");
        }

        const recentResult = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM invoice_email_delivery
           WHERE company_id = $1 AND invoice_id = $2
             AND sent_at >= CURRENT_TIMESTAMP - interval '24 hours'`,
          [companyId, row.id],
        );
        if (Number(recentResult.rows[0]?.count ?? "0") >= maxPerDay) {
          throw new InvoiceEmailError(
            "validation",
            "Too many emails have been sent for this invoice in the last 24 hours. Try again later.",
          );
        }

        if (input.documentKind === "credit_note") {
          if (!row.cn_id || !row.cn_number || !row.cn_share_token || !row.cn_terms) {
            throw new InvoiceEmailError(
              "validation",
              "Issue a credit note before sending it by email.",
            );
          }
          const hydratedCnTerms: Invoice = row.cn_terms.currency
            ? row.cn_terms
            : { ...row.cn_terms, currency: row.cn_currency ?? row.currency };
          const creditNote: PublicCreditNote = {
            number: row.cn_number,
            originalInvoiceNumber: row.number,
            originalIssueDate: hydratedCnTerms.issueDate,
            issueDate: row.cn_issue_date ?? hydratedCnTerms.issueDate,
            reason: row.cn_reason ?? "",
            invoice: hydratedCnTerms,
            companyName: row.company_name,
          };
          return {
            kind: "credit_note" as const,
            invoiceId: row.id,
            creditNoteId: row.cn_id,
            documentNumber: row.cn_number,
            shareToken: row.cn_share_token,
            creditNote,
          };
        }

        const hydratedTerms: Invoice = row.terms.currency
          ? row.terms
          : { ...row.terms, currency: row.currency };
        const issuedInvoice: IssuedInvoice = {
          number: row.number,
          invoice: hydratedTerms,
          companyName: row.company_name,
        };
        return {
          kind: "invoice" as const,
          invoiceId: row.id,
          creditNoteId: null,
          documentNumber: row.number,
          shareToken: row.share_token,
          issuedInvoice,
        };
      });

      // Phase 2: Render PDF + email and transmit outside the DB transaction so no DB connection/locks are held during network I/O.
      const pdf =
        prepared.kind === "credit_note"
          ? await renderCreditNotePdf(prepared.creditNote)
          : await renderInvoicePdf(prepared.issuedInvoice);

      const rendered =
        prepared.kind === "credit_note"
          ? renderCreditNoteEmail({
              creditNote: prepared.creditNote,
              shareToken: prepared.shareToken,
              note,
              baseUrl: options?.baseUrl,
            })
          : renderInvoiceEmail({
              document: prepared.issuedInvoice,
              shareToken: prepared.shareToken,
              note,
              baseUrl: options?.baseUrl,
            });

      let status: "sent" | "failed" = "sent";
      let providerMessageId: string | null = null;
      let errorMessage: string | null = null;

      try {
        const result = await transport.send({
          to: recipientEmail,
          replyTo: rendered.replyTo,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          attachments: [
            {
              filename: pdf.filename,
              content: pdf.buffer,
              contentType: "application/pdf",
            },
          ],
        });
        providerMessageId = result.messageId;
      } catch (error) {
        status = "failed";
        errorMessage = sanitizeProviderError(error);
      }

      // Phase 3: Always record the delivery audit trail once Phase 1 authorised the send and Phase 2 attempted transmission.
      const deliveryId = randomUUID();
      const inserted = await database.query<DeliveryRow>(
        `WITH inserted AS (
           INSERT INTO invoice_email_delivery (
             id, company_id, invoice_id, credit_note_id, document_kind, document_number,
             recipient_email, subject, message_note, status, provider, provider_message_id,
             error_message, sent_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING *
         )
         SELECT d.id, d.invoice_id, d.credit_note_id, d.document_kind, d.document_number,
                d.recipient_email, d.subject, d.message_note, d.status, d.provider,
                d.error_message, coalesce(u.name, '') AS sent_by_name, d.sent_at
         FROM inserted d
         LEFT JOIN "user" u ON u.id = d.sent_by`,
        [
          deliveryId,
          companyId,
          prepared.invoiceId,
          prepared.creditNoteId,
          prepared.kind,
          prepared.documentNumber,
          recipientEmail,
          rendered.subject,
          note,
          status,
          transport.provider,
          providerMessageId,
          errorMessage,
          userId,
        ],
      );

      const insertedRow = inserted.rows[0];
      if (!insertedRow) {
        throw new InvoiceEmailError("not-found", "Could not record email delivery.");
      }
      const delivery = toDeliveryRecord(insertedRow);
      return errorMessage ? { delivery, error: errorMessage } : { delivery };
    },
  };
}
