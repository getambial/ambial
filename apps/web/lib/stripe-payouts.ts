import type { Currency, SerializedMoney } from "@ambial/core/money";

export const MAX_STRIPE_CSV_BYTES = 2 * 1024 * 1024;

export type StripePayoutActivityItem = {
  balanceTransactionId: string;
  reportingCategory: string;
  createdDate: string;
  description: string;
  gross: SerializedMoney;
  fee: SerializedMoney;
  net: SerializedMoney;
};

export type StripePayoutBatchSummary = {
  id: string;
  payoutId: string;
  payoutDate: string;
  currency: Currency;
  grossSales: SerializedMoney;
  refunds: SerializedMoney;
  fees: SerializedMoney;
  net: SerializedMoney;
  transactionCount: number;
  matchedTransactionId: string | null;
  importedAt: string;
};

export type PreviewStripePayoutBatch = {
  payoutId: string;
  payoutDate: string;
  currency: Currency;
  grossSales: SerializedMoney;
  refunds: SerializedMoney;
  fees: SerializedMoney;
  net: SerializedMoney;
  transactionCount: number;
  items: StripePayoutActivityItem[];
  status: "new" | "duplicate";
};

export type StripePayoutPreview = {
  fileHash: string;
  batches: PreviewStripePayoutBatch[];
  newCount: number;
  duplicateCount: number;
};

export type StripePayoutImportResult = {
  importedCount: number;
  duplicateCount: number;
};

export type StripePayoutCandidate = {
  batchId: string;
  payoutId: string;
  payoutDate: string;
  grossSales: SerializedMoney;
  refunds: SerializedMoney;
  fees: SerializedMoney;
  net: SerializedMoney;
  transactionCount: number;
  referenceMatch: boolean;
};

export type MatchedStripePayout = {
  matchId: string;
  batchId: string;
  payoutId: string;
  payoutDate: string;
  grossSales: SerializedMoney;
  refunds: SerializedMoney;
  fees: SerializedMoney;
  net: SerializedMoney;
  transactionCount: number;
};

export type MatchStripePayoutInput = {
  approvalId: string;
  transactionId: string;
  evidenceHash: string;
  batchId: string;
};

export type ReverseStripePayoutMatchInput = {
  transactionId: string;
  matchId: string;
  evidenceHash: string;
  reason: string;
};
