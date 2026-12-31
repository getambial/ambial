import type { SerializedMoney } from "@ambial/core/money";

export type PreviewDirectorLoanRepaymentInput = {
  transactionId: string;
  evidenceHash: string;
  partyId?: string;
};

export type RecordDirectorLoanRepaymentInput = PreviewDirectorLoanRepaymentInput & {
  expectedBefore: SerializedMoney;
};

export type DirectorLoanRepaymentPreview = {
  before: SerializedMoney;
  repayment: SerializedMoney;
  after: SerializedMoney;
  eligible: boolean;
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
