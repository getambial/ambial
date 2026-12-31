import type { SerializedMoney } from "@ambial/core/money";

export type PreviewDirectorLoanRepaymentInput = {
  transactionId: string;
  evidenceHash: string;
  partyId?: string;
};

export type RecordDirectorLoanRepaymentInput = {
  transactionId: string;
  evidenceHash: string;
  expectedBefore: SerializedMoney;
  partyId: string;
  previewToken: string;
};

export type DirectorLoanRepaymentPreview = {
  before: SerializedMoney;
  repayment: SerializedMoney;
  after: SerializedMoney;
  eligible: boolean;
  partyId: string;
  partyName: string;
  previewToken: string;
};

export type DirectorLoanEntry = {
  id: string;
  date: string;
  label: string;
  kind: "advance" | "repayment" | "personal-expense" | "opening-balance";
  amount: SerializedMoney;
  partyId?: string;
  partyName?: string;
};
