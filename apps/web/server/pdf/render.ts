import "server-only";

import { renderToBuffer } from "@react-pdf/renderer";
import React from "react";

import type { IssuedInvoice, PublicCreditNote } from "@/lib/invoices";
import {
  InvoicePdfDocument,
  type InvoicePdfInput,
  safePdfFilename,
  safePdfLogoDataUrl,
} from "./invoice-document";

export type RenderedPdf = {
  buffer: Buffer;
  filename: string;
};

async function renderPdfWithLogoFallback(input: InvoicePdfInput): Promise<Buffer> {
  try {
    return (await renderToBuffer(
      React.createElement(InvoicePdfDocument, input) as never,
    )) as Buffer;
  } catch (error) {
    const hasLogo = Boolean(safePdfLogoDataUrl(input.record.invoice.seller?.logoDataUrl));
    if (!hasLogo || input.omitLogo) throw error;
    // Degrade gracefully to a logo-less PDF if a stored image fails decoding in PDFKit.
    console.error(
      "Invoice PDF rendered without logo:",
      error instanceof Error ? error.message : error,
    );
    return (await renderToBuffer(
      React.createElement(InvoicePdfDocument, { ...input, omitLogo: true }) as never,
    )) as Buffer;
  }
}

export async function renderInvoicePdf(record: IssuedInvoice): Promise<RenderedPdf> {
  const buffer = await renderPdfWithLogoFallback({ kind: "invoice", record });
  return {
    buffer,
    filename: safePdfFilename("invoice", record.number),
  };
}

export async function renderCreditNotePdf(record: PublicCreditNote): Promise<RenderedPdf> {
  const buffer = await renderPdfWithLogoFallback({ kind: "credit-note", record });
  return {
    buffer,
    filename: safePdfFilename("credit-note", record.number),
  };
}

export function pdfDownloadResponse(
  pdf: RenderedPdf,
  disposition: "attachment" | "inline" = "attachment",
): Response {
  const safeName = safePdfFilename("document", pdf.filename.replace(/\.pdf$/i, ""));
  return new Response(new Uint8Array(pdf.buffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(pdf.buffer.byteLength),
      "Content-Disposition": `${disposition}; filename="${safeName}"`,
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
