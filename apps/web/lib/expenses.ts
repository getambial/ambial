import type { SerializedMoney } from "@ambial/core/money";

export const MAX_EXPENSE_DESCRIPTION_LENGTH = 1000;

export type RecordExpenseInput = {
  transactionId: string;
  evidenceHash: string;
  category: string;
  categoryName: string;
  expenseDescription?: string;
};
export type RecordExpensesInput = Pick<
  RecordExpenseInput,
  "category" | "categoryName" | "expenseDescription"
> & {
  approvalId: string;
  transactions: Pick<RecordExpenseInput, "transactionId" | "evidenceHash">[];
};

export type ChangeExpenseCategoriesInput = {
  approvalId: string;
  category: string;
  categoryName: string;
  transactions: {
    transactionId: string;
    evidenceHash: string;
    category: string;
    categoryName: string;
    categoryRevision: number;
  }[];
};

export type ApprovedExpense = {
  personalExpenseId?: string;
  transactionId: string;
  description: string;
  expenseDescription?: string;
  date: string;
  category: string;
  categoryName: string;
  amount: SerializedMoney;
};
export type ExpenseReport = { approved: ApprovedExpense[]; pendingCount: number };

export type ExpenseCategoryChoice = { id: string; name: string };
