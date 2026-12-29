import "server-only";
import type {
  RecordPersonalExpenseInput,
  ReversePersonalExpenseInput,
} from "../../lib/personal-expenses";
import { getDatabase } from "../database";
import { personalExpenseStore } from "./store";

export { PersonalExpenseError } from "./error";

export function recordPersonalExpense(
  userId: string,
  companyId: string,
  input: RecordPersonalExpenseInput,
) {
  return personalExpenseStore(getDatabase()).recordPersonalExpense(userId, companyId, input);
}

export function listPersonalExpenses(userId: string, companyId: string) {
  return personalExpenseStore(getDatabase()).listPersonalExpenses(userId, companyId);
}

export function reversePersonalExpense(
  userId: string,
  companyId: string,
  input: ReversePersonalExpenseInput,
): Promise<void> {
  return personalExpenseStore(getDatabase()).reversePersonalExpense(userId, companyId, input);
}
