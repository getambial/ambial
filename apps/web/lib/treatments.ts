import type { SerializedMoney } from "@ambial/core/money";

export type BankTreatmentKind =
  | "other-income"
  | "expense-refund"
  | "dividend"
  | "tax-payment"
  | "owner-drawings"
  | "owner-capital";

export const MAX_TREATMENT_NOTE_LENGTH = 500;
export const MAX_REVERSAL_REASON_LENGTH = 500;

export type BankTreatment = {
  id: string;
  kind: BankTreatmentKind;
  category: string | null;
  categoryName: string | null;
  note: string | null;
  amount: SerializedMoney;
  approvedAt: string;
};

export type BankReversalEntry = {
  id: string;
  kind:
    | "expense"
    | "stripe-payout"
    | "invoice-payment"
    | "director-loan"
    | "loan-repayment"
    | BankTreatmentKind;
  reason: string;
  reversedAt: string;
  reversedByName: string;
};

export type RecordBankTreatmentInput = {
  approvalId: string;
  transactionId: string;
  evidenceHash: string;
  kind: BankTreatmentKind;
  category?: string;
  categoryName?: string;
  note?: string;
};

export type ReverseBankTreatmentInput = {
  transactionId: string;
  treatmentId: string;
  evidenceHash: string;
  reason: string;
};

export type ReverseBankExpenseInput = {
  transactionId: string;
  evidenceHash: string;
  approvalGeneration: number;
  reason: string;
};
