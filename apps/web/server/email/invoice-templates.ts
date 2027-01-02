import "server-only";

import { invoiceCurrency } from "@ambial/core/invoices";
import { negateMoney, parseMoney } from "@ambial/core/money";
import { formatDate } from "@/lib/format";
import {
  type IssuedInvoice,
  type PublicCreditNote,
  publicCreditNotePath,
  publicInvoicePath,
} from "@/lib/invoices";
import { formatPdfMoney } from "@/server/pdf/invoice-document";
import {
  type EmailBlock,
  type EmailDetailRow,
  type RenderedEmailContent,
  renderEmail,
  singleLine,
} from "./base-template";
import { normalizeEmailAddress } from "./config";

export const MAX_EMAIL_NOTE_LENGTH = 2000;

export type { RenderedEmailContent };

export function normalizeEmailNote(raw?: string | null): string | null {
  if (!raw) return null;
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return null;
  if (normalized.length > MAX_EMAIL_NOTE_LENGTH) {
    throw new Error(`Personal note must be ${MAX_EMAIL_NOTE_LENGTH} characters or fewer.`);
  }
  return normalized;
}

export function resolvePublicBaseUrl(
  baseUrl: string | undefined = process.env.AMBIAL_URL,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    if (nodeEnv === "production") {
      throw new Error("AMBIAL_URL must be configured before sending document emails.");
    }
    return "http://localhost:3000";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("AMBIAL_URL must be a valid http or https URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("AMBIAL_URL must use http or https.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("AMBIAL_URL must not contain credentials.");
  }
  return parsed.origin;
}

export function buildPublicDocumentUrl(
  pathname: string,
  baseUrl: string | undefined = process.env.AMBIAL_URL,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string {
  const origin = resolvePublicBaseUrl(baseUrl, nodeEnv);
  return new URL(pathname, origin).href;
}

export function renderInvoiceEmail({
  document,
  shareToken,
  note,
  baseUrl,
}: {
  document: IssuedInvoice;
  shareToken: string;
  note?: string | null;
  baseUrl?: string;
}): RenderedEmailContent {
  const { number, invoice, companyName } = document;
  const sellerName = singleLine(invoice.seller?.name || companyName);
  const buyerName = singleLine(invoice.buyer?.name || invoice.customer);
  const currency = invoiceCurrency(invoice);
  const formattedTotal = formatPdfMoney(parseMoney(invoice.amount, currency));
  const issueDate = formatDate(invoice.issueDate);
  const dueDate = formatDate(invoice.dueDate);
  const publicUrl = buildPublicDocumentUrl(publicInvoicePath(shareToken), baseUrl);
  const cleanNote = normalizeEmailNote(note);
  const replyTo = invoice.seller?.email
    ? (normalizeEmailAddress(invoice.seller.email) ?? undefined)
    : undefined;

  const blocks: EmailBlock[] = [
    ...(cleanNote ? [{ type: "callout" as const, text: cleanNote }] : []),
    {
      type: "details",
      rows: [
        { label: "Invoice date", value: issueDate },
        { label: "Payment due", value: dueDate },
        { label: "Amount due", value: formattedTotal, emphasize: true },
      ],
    },
    { type: "button", label: "View invoice", href: publicUrl },
    {
      type: "paragraph",
      text: "A PDF copy is attached to this email, or you can view and download it using the link above.",
    },
    ...(replyTo
      ? [
          {
            type: "paragraph" as const,
            muted: true,
            text: "Questions? Reply directly to this email.",
          },
        ]
      : []),
  ];

  return renderEmail({
    subject: `Invoice ${number} from ${sellerName}`,
    preheader: `Invoice ${number} for ${formattedTotal}, due ${dueDate}.`,
    eyebrow: number,
    heading: `Invoice from ${sellerName}`,
    intro: `Hello ${buyerName}, please find your invoice attached as a PDF.`,
    blocks,
    footer: `Sent by ${sellerName}`,
    replyTo,
  });
}

export function renderCreditNoteEmail({
  creditNote,
  shareToken,
  note,
  baseUrl,
}: {
  creditNote: PublicCreditNote;
  shareToken: string;
  note?: string | null;
  baseUrl?: string;
}): RenderedEmailContent {
  const { number, originalInvoiceNumber, issueDate, reason, invoice, companyName } = creditNote;
  const sellerName = singleLine(invoice.seller?.name || companyName);
  const buyerName = singleLine(invoice.buyer?.name || invoice.customer);
  const currency = invoiceCurrency(invoice);
  const formattedTotal = formatPdfMoney(negateMoney(parseMoney(invoice.amount, currency)));
  const formattedIssueDate = formatDate(issueDate);
  const publicUrl = buildPublicDocumentUrl(publicCreditNotePath(shareToken), baseUrl);
  const cleanNote = normalizeEmailNote(note);
  const cleanReason = reason ? singleLine(reason) : "";
  const replyTo = invoice.seller?.email
    ? (normalizeEmailAddress(invoice.seller.email) ?? undefined)
    : undefined;

  const rows: EmailDetailRow[] = [
    { label: "Credit note date", value: formattedIssueDate },
    { label: "Original invoice", value: originalInvoiceNumber },
    ...(cleanReason ? [{ label: "Reason", value: cleanReason }] : []),
    { label: "Total credit", value: formattedTotal, emphasize: true },
  ];

  const blocks: EmailBlock[] = [
    ...(cleanNote ? [{ type: "callout" as const, text: cleanNote }] : []),
    { type: "details", rows },
    { type: "button", label: "View credit note", href: publicUrl },
    {
      type: "paragraph",
      text: "A PDF copy is attached to this email, or you can view and download it using the link above.",
    },
    ...(replyTo
      ? [
          {
            type: "paragraph" as const,
            muted: true,
            text: "Questions? Reply directly to this email.",
          },
        ]
      : []),
  ];

  return renderEmail({
    subject: `Credit note ${number} from ${sellerName}`,
    preheader: `Credit note ${number} for ${formattedTotal} against ${originalInvoiceNumber}.`,
    eyebrow: number,
    heading: `Credit note from ${sellerName}`,
    intro: `Hello ${buyerName}, please find your credit note attached as a PDF.`,
    blocks,
    footer: `Sent by ${sellerName}`,
    replyTo,
  });
}
