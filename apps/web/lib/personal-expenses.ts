import type { SerializedMoney } from "@ambial/core/money";

export type RecordPersonalExpenseInput = {
  approvalId: string;
  supplier: string;
  date: string;
  amount: SerializedMoney;
  category: string;
  categoryName: string;
  purpose: string;
  receiptId: string | null;
  vatRateId?: string;
  partyId?: string;
};

export type PersonalExpense = {
  reversal?: { reason: string; reversedAt: string; reversedByName: string } | null;
  paidByName: string;
  partyId?: string;
  id: string;
  supplier: string;
  date: string;
  amount: SerializedMoney;
  category: string;
  categoryName: string;
  purpose: string;
  vatRateId?: string;
};

export type ReversePersonalExpenseInput = {
  expenseId: string;
  amount: SerializedMoney;
  reason: string;
};
