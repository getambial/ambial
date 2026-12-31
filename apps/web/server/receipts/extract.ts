import "server-only";

import { extractText } from "unpdf";
import { parseReceiptMetadata } from "../../lib/receipt-parser";
import type { ReceiptExtractedMetadata } from "../../lib/receipts";

export type ReceiptExtractionInput = {
  bytes: Buffer;
  contentType: string;
  fileName: string;
};

/**
 * Pluggable receipt extractor contract.
 * Tier 1 uses `localReceiptExtractor` (zero external APIs, local PDF text + filename hints).
 * Future OCR/Vision providers implement this same interface and produce `ReceiptExtractedMetadata`.
 */
export type ReceiptExtractor = {
  readonly id: string;
  extract(input: ReceiptExtractionInput): Promise<ReceiptExtractedMetadata | null>;
};

export const localReceiptExtractor: ReceiptExtractor = {
  id: "local",
  async extract({ bytes, contentType, fileName }) {
    let text: string | null = null;
    if (contentType === "application/pdf") {
      try {
        const result = await extractText(new Uint8Array(bytes), { mergePages: true });
        const raw = typeof result.text === "string" ? result.text.trim() : "";
        if (raw) text = raw;
      } catch {
        // Encrypted, scanned, or non-standard PDFs must never block receipt upload.
        text = null;
      }
    }
    const parsed = parseReceiptMetadata(text, fileName);
    if (!parsed) return null;
    return { ...parsed, extractorId: "local" };
  },
};

export function getReceiptExtractor(): ReceiptExtractor {
  return localReceiptExtractor;
}

/**
 * Extracts receipt metadata using the configured `ReceiptExtractor` (defaults to local PDF/filename).
 */
export async function extractReceiptMetadata(
  bytes: Buffer,
  contentType: string,
  fileName: string,
  extractor: ReceiptExtractor = getReceiptExtractor(),
): Promise<ReceiptExtractedMetadata | null> {
  return extractor.extract({ bytes, contentType, fileName });
}
