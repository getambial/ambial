import "server-only";

import { extractText } from "unpdf";
import { parseReceiptMetadata } from "../../lib/receipt-parser";
import type { ReceiptExtractedMetadata } from "../../lib/receipts";

/**
 * Extracts text locally from digital PDFs using `unpdf` (zero external APIs) and runs the
 * deterministic receipt parser. Images and image-only/encrypted PDFs fall back cleanly to
 * filename-based hints without ever blocking receipt uploads.
 */
export async function extractReceiptMetadata(
  bytes: Buffer,
  contentType: string,
  fileName: string,
): Promise<ReceiptExtractedMetadata | null> {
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
  return parseReceiptMetadata(text, fileName);
}
