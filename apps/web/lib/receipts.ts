import type { SerializedMoney } from "@ambial/core/money";

export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

export type ReceiptExtractionSource = "pdf-text" | "filename";

export type ReceiptExtractedMetadata = {
  source: ReceiptExtractionSource;
  supplier?: string;
  date?: string;
  total?: SerializedMoney;
  vat?: SerializedMoney;
  reference?: string;
};

export type Receipt = {
  id: string;
  fileName: string;
  contentType: string;
  uploadedAt: string;
  transactionId: string | null;
  personalExpenseId?: string | null;
  extracted?: ReceiptExtractedMetadata | null;
};
