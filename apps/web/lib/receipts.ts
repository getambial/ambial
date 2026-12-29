export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

export type Receipt = {
  id: string;
  fileName: string;
  contentType: string;
  uploadedAt: string;
  transactionId: string | null;
  personalExpenseId?: string | null;
};
