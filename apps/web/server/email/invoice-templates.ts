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
import { normalizeEmailAddress, stripControlChars } from "./config";

export const MAX_EMAIL_NOTE_LENGTH = 2000;

export type RenderedEmailContent = {
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function singleLine(value: string): string {
  return stripControlChars(value).replace(/\s+/g, " ").trim();
}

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

function emailLayout(content: string, sellerName: string): string {
  const safeSeller = escapeHtml(sellerName);
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${safeSeller}</title>
</head>
<body style="margin:0;padding:0;background:#f4f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#172128;">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#f4f7f9;padding:32px 16px;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%;">
      <tr><td style="background:#ffffff;border-radius:12px;border:1px solid #e3e8eb;padding:32px;">
        ${content}
      </td></tr>
      <tr><td style="padding:20px 0 0;text-align:center;">
        <p style="margin:0;font-size:12px;color:#6b7780;">Sent by ${safeSeller}</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

function detailRow(label: string, value: string, emphasize = false): string {
  const valueStyle = emphasize
    ? "font-size:20px;font-weight:700;color:#172128;font-variant-numeric:tabular-nums;"
    : "font-size:14px;font-weight:500;color:#172128;font-variant-numeric:tabular-nums;";
  return `<tr>
    <td style="padding:6px 0;font-size:13px;color:#5b6770;">${escapeHtml(label)}</td>
    <td align="right" style="padding:6px 0;${valueStyle}">${escapeHtml(value)}</td>
  </tr>`;
}

function ctaButton(label: string, href: string): string {
  return `<p style="margin:24px 0 0;">
    <a href="${escapeHtml(href)}" style="display:inline-block;background:#172128;color:#ffffff;font-size:14px;font-weight:600;padding:12px 24px;border-radius:999px;text-decoration:none;">${escapeHtml(label)}</a>
  </p>`;
}

function noteSection(note: string | null): string {
  if (!note) return "";
  return `<div style="margin:20px 0 0;padding:14px 16px;background:#f4f7f9;border-radius:8px;font-size:14px;line-height:1.55;color:#172128;white-space:pre-wrap;">${escapeHtml(note)}</div>`;
}

function replyNotice(replyTo?: string): string {
  if (!replyTo) return "";
  return `<p style="margin:20px 0 0;font-size:13px;color:#6b7780;">Questions? Reply directly to this email.</p>`;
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

  const subject = singleLine(`Invoice ${number} from ${sellerName}`).slice(0, 300);

  const html = emailLayout(
    `
      <p style="margin:0 0 4px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6b7780;">${escapeHtml(number)}</p>
      <h1 style="margin:0 0 8px;font-size:22px;font-weight:600;letter-spacing:-0.02em;color:#172128;">Invoice from ${escapeHtml(sellerName)}</h1>
      <p style="margin:0;font-size:14px;line-height:1.5;color:#5b6770;">Hello ${escapeHtml(buyerName)}, please find your invoice attached as a PDF.</p>
      ${noteSection(cleanNote)}
      <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin:22px 0 0;border-top:1px solid #e3e8eb;border-bottom:1px solid #e3e8eb;padding:12px 0;">
        ${detailRow("Invoice date", issueDate)}
        ${detailRow("Payment due", dueDate)}
        ${detailRow("Amount due", formattedTotal, true)}
      </table>
      ${ctaButton("View invoice", publicUrl)}
      <p style="margin:16px 0 0;font-size:13px;color:#5b6770;">A PDF copy is attached to this email, or you can view and download it using the link above.</p>
      ${replyNotice(replyTo)}
    `,
    sellerName,
  );

  const textLines = [
    `Invoice ${number} from ${sellerName}`,
    "",
    `Hello ${buyerName},`,
    "",
    "Please find your invoice attached as a PDF.",
    ...(cleanNote ? ["", cleanNote] : []),
    "",
    `Invoice date: ${issueDate}`,
    `Payment due: ${dueDate}`,
    `Amount due: ${formattedTotal}`,
    "",
    `View invoice: ${publicUrl}`,
    ...(replyTo ? ["", "Questions? Reply directly to this email."] : []),
  ];

  return {
    subject,
    html,
    text: textLines.join("\n"),
    ...(replyTo ? { replyTo } : {}),
  };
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

  const subject = singleLine(`Credit note ${number} from ${sellerName}`).slice(0, 300);

  const html = emailLayout(
    `
      <p style="margin:0 0 4px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6b7780;">${escapeHtml(number)}</p>
      <h1 style="margin:0 0 8px;font-size:22px;font-weight:600;letter-spacing:-0.02em;color:#172128;">Credit note from ${escapeHtml(sellerName)}</h1>
      <p style="margin:0;font-size:14px;line-height:1.5;color:#5b6770;">Hello ${escapeHtml(buyerName)}, please find your credit note attached as a PDF.</p>
      ${noteSection(cleanNote)}
      <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin:22px 0 0;border-top:1px solid #e3e8eb;border-bottom:1px solid #e3e8eb;padding:12px 0;">
        ${detailRow("Credit note date", formattedIssueDate)}
        ${detailRow("Original invoice", originalInvoiceNumber)}
        ${cleanReason ? detailRow("Reason", cleanReason) : ""}
        ${detailRow("Total credit", formattedTotal, true)}
      </table>
      ${ctaButton("View credit note", publicUrl)}
      <p style="margin:16px 0 0;font-size:13px;color:#5b6770;">A PDF copy is attached to this email, or you can view and download it using the link above.</p>
      ${replyNotice(replyTo)}
    `,
    sellerName,
  );

  const textLines = [
    `Credit note ${number} from ${sellerName}`,
    "",
    `Hello ${buyerName},`,
    "",
    "Please find your credit note attached as a PDF.",
    ...(cleanNote ? ["", cleanNote] : []),
    "",
    `Credit note date: ${formattedIssueDate}`,
    `Original invoice: ${originalInvoiceNumber}`,
    ...(cleanReason ? [`Reason: ${cleanReason}`] : []),
    `Total credit: ${formattedTotal}`,
    "",
    `View credit note: ${publicUrl}`,
    ...(replyTo ? ["", "Questions? Reply directly to this email."] : []),
  ];

  return {
    subject,
    html,
    text: textLines.join("\n"),
    ...(replyTo ? { replyTo } : {}),
  };
}
