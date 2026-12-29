import "server-only";

import type {
  ChangeExpenseCategoriesInput,
  RecordExpenseInput,
  RecordExpensesInput,
} from "../../lib/expenses";
import { getDatabase } from "../database";
import { expenseStore } from "./store";

export { ExpenseStoreError } from "./store";

export function recordExpense(userId: string, companyId: string, input: RecordExpenseInput) {
  return expenseStore(getDatabase()).recordExpense(userId, companyId, input);
}
export function recordExpenses(userId: string, companyId: string, input: RecordExpensesInput) {
  return expenseStore(getDatabase()).recordExpenses(userId, companyId, input);
}
export function changeExpenseCategories(
  userId: string,
  companyId: string,
  input: ChangeExpenseCategoriesInput,
) {
  return expenseStore(getDatabase()).changeExpenseCategories(userId, companyId, input);
}
export function countPendingReview(userId: string, companyId: string) {
  return expenseStore(getDatabase()).countPendingReview(userId, companyId);
}
export function loadExpenseReport(
  userId: string,
  companyId: string,
  period: { from: string; to: string },
) {
  return expenseStore(getDatabase()).loadExpenseReport(userId, companyId, period);
}
