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
import {
  normalizeEmailNote,
  renderCreditNoteEmail,
  renderInvoiceEmail,
  resolvePublicBaseUrl,
} from "./invoice-templates";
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
             AND d.status IN ('sent', 'failed')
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
      if (!input || typeof input !== "object") {
        throw new InvoiceEmailError("validation", "Enter valid email details.");
      }
      if (typeof input.invoiceId !== "string" || !input.invoiceId.trim()) {
        throw new InvoiceEmailError("validation", t("server.invoiceUnavailable"));
      }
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

      const maxPerDay = options?.maxPerDay ?? DEFAULT_MAX_EMAILS_PER_INVOICE_PER_DAY;
      const invoiceId = input.invoiceId.trim();

      // Phase 1: Inside a short transaction following the established lock hierarchy
      // (company_member FOR SHARE -> company FOR SHARE -> invoice FOR UPDATE), verify
      // membership/permission, validate email configuration and base URL, check document state
      // and 24h rate limit, and reserve a 'pending' delivery slot so concurrent sends cannot
      // bypass the rate limit.
      const prepared = await write(userId, companyId, "invoices.write", async (client) => {
        let transport: EmailTransport;
        try {
          transport = options?.transport ?? createEmailTransportFromEnv();
        } catch (error) {
          if (error instanceof EmailTransportError) {
            throw new InvoiceEmailError("validation", error.message);
          }
          throw error;
        }

        let publicBaseUrl: string;
        try {
          publicBaseUrl = resolvePublicBaseUrl(options?.baseUrl);
        } catch (error) {
          throw new InvoiceEmailError(
            "validation",
            error instanceof Error ? error.message : "AMBIAL_URL is invalid.",
          );
        }

        // Lock invoice row first (consistent with invoice-store.ts lock ordering) so parallel
        // send attempts serialise on the rate-limit count and slot reservation.
        const invResult = await client.query<{
          id: string;
          number: string | null;
          share_token: string | null;
          currency: Currency;
          terms: Invoice;
        }>(
          `SELECT id, number, share_token, currency, terms
           FROM invoice
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [companyId, invoiceId],
        );

        const inv = invResult.rows[0];
        if (!inv) {
          throw new InvoiceEmailError("not-found", t("server.invoiceUnavailable"));
        }
        if (!inv.number || !inv.share_token) {
          throw new InvoiceEmailError(
            "validation",
            "Issue the invoice before sending it by email.",
          );
        }

        const metaResult = await client.query<{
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
          `SELECT c.name AS company_name,
                  EXISTS (
                    SELECT 1 FROM invoice_void v
                    WHERE v.company_id = $1 AND v.invoice_id = $2
                  ) AS is_voided,
                  cn.id AS cn_id, cn.number AS cn_number, cn.share_token AS cn_share_token,
                  cn.issue_date::text AS cn_issue_date, cn.reason AS cn_reason,
                  cn.currency AS cn_currency, cn.terms AS cn_terms
           FROM company c
           LEFT JOIN invoice_credit_note cn
             ON cn.company_id = c.id AND cn.invoice_id = $2
           WHERE c.id = $1`,
          [companyId, inv.id],
        );

        const meta = metaResult.rows[0];
        if (!meta) {
          throw new InvoiceEmailError("not-found", t("server.companyUnavailable"));
        }
        if (meta.is_voided) {
          throw new InvoiceEmailError("validation", "Voided invoices cannot be sent by email.");
        }

        const recentResult = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM invoice_email_delivery
           WHERE company_id = $1 AND invoice_id = $2
             AND sent_at >= CURRENT_TIMESTAMP - interval '24 hours'`,
          [companyId, inv.id],
        );
        if (Number(recentResult.rows[0]?.count ?? "0") >= maxPerDay) {
          throw new InvoiceEmailError(
            "validation",
            "Too many emails have been sent for this invoice in the last 24 hours. Try again later.",
          );
        }

        const deliveryId = randomUUID();

        if (input.documentKind === "credit_note") {
          if (!meta.cn_id || !meta.cn_number || !meta.cn_share_token || !meta.cn_terms) {
            throw new InvoiceEmailError(
              "validation",
              "Issue a credit note before sending it by email.",
            );
          }
          const hydratedCnTerms: Invoice = meta.cn_terms.currency
            ? meta.cn_terms
            : { ...meta.cn_terms, currency: meta.cn_currency ?? inv.currency };
          const creditNote: PublicCreditNote = {
            number: meta.cn_number,
            originalInvoiceNumber: inv.number,
            originalIssueDate: hydratedCnTerms.issueDate,
            issueDate: meta.cn_issue_date ?? hydratedCnTerms.issueDate,
            reason: meta.cn_reason ?? "",
            invoice: hydratedCnTerms,
            companyName: meta.company_name,
          };
          const rendered = renderCreditNoteEmail({
            creditNote,
            shareToken: meta.cn_share_token,
            note,
            baseUrl: publicBaseUrl,
          });
          await client.query(
            `INSERT INTO invoice_email_delivery (
               id, company_id, invoice_id, credit_note_id, document_kind, document_number,
               recipient_email, subject, message_note, status, provider, sent_by
             )
             VALUES ($1, $2, $3, $4, 'credit_note', $5, $6, $7, $8, 'pending', $9, $10)`,
            [
              deliveryId,
              companyId,
              inv.id,
              meta.cn_id,
              meta.cn_number,
              recipientEmail,
              rendered.subject,
              note,
              transport.provider,
              userId,
            ],
          );
          return {
            kind: "credit_note" as const,
            deliveryId,
            transport,
            rendered,
            creditNote,
          };
        }

        const hydratedTerms: Invoice = inv.terms.currency
          ? inv.terms
          : { ...inv.terms, currency: inv.currency };
        const issuedInvoice: IssuedInvoice = {
          number: inv.number,
          invoice: hydratedTerms,
          companyName: meta.company_name,
        };
        const rendered = renderInvoiceEmail({
          document: issuedInvoice,
          shareToken: inv.share_token,
          note,
          baseUrl: publicBaseUrl,
        });
        await client.query(
          `INSERT INTO invoice_email_delivery (
             id, company_id, invoice_id, credit_note_id, document_kind, document_number,
             recipient_email, subject, message_note, status, provider, sent_by
           )
           VALUES ($1, $2, $3, NULL, 'invoice', $4, $5, $6, $7, 'pending', $8, $9)`,
          [
            deliveryId,
            companyId,
            inv.id,
            inv.number,
            recipientEmail,
            rendered.subject,
            note,
            transport.provider,
            userId,
          ],
        );
        return {
          kind: "invoice" as const,
          deliveryId,
          transport,
          rendered,
          issuedInvoice,
        };
      });

      // Phase 2: Render PDF and transmit outside the DB transaction so no DB connection or lock is
      // held during PDF rendering or network I/O. Any error finalises the reserved row as 'failed'.
      let status: "sent" | "failed" = "sent";
      let providerMessageId: string | null = null;
      let errorMessage: string | null = null;

      try {
        const pdf =
          prepared.kind === "credit_note"
            ? await renderCreditNotePdf(prepared.creditNote)
            : await renderInvoicePdf(prepared.issuedInvoice);

        const result = await prepared.transport.send({
          to: recipientEmail,
          replyTo: prepared.rendered.replyTo,
          subject: prepared.rendered.subject,
          html: prepared.rendered.html,
          text: prepared.rendered.text,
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

      // Phase 3: Finalise the reserved audit row with the actual delivery outcome.
      const updated = await database.query<DeliveryRow>(
        `WITH finalised AS (
           UPDATE invoice_email_delivery
           SET status = $2,
               provider_message_id = $3,
               error_message = $4,
               sent_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND company_id = $5
           RETURNING *
         )
         SELECT d.id, d.invoice_id, d.credit_note_id, d.document_kind, d.document_number,
                d.recipient_email, d.subject, d.message_note, d.status, d.provider,
                d.error_message, coalesce(u.name, '') AS sent_by_name, d.sent_at
         FROM finalised d
         LEFT JOIN "user" u ON u.id = d.sent_by`,
        [prepared.deliveryId, status, providerMessageId, errorMessage, companyId],
      );

      const updatedRow = updated.rows[0];
      if (!updatedRow) {
        throw new InvoiceEmailError("not-found", "Could not record email delivery.");
      }
      const delivery = toDeliveryRecord(updatedRow);
      return errorMessage ? { delivery, error: errorMessage } : { delivery };
    },
  };
}
