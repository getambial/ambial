import type { SerializedMoney } from "@ambial/core/money";

export type PaymentCandidate = {
  invoiceId: string;
  version: number;
  number: string;
  customer: string;
  amount: SerializedMoney;
  referenceMatch: boolean;
};

export type MatchPaymentInput = {
  approvalId: string;
  transactionId: string;
  evidenceHash: string;
  invoiceId: string;
  invoiceVersion: number;
};
