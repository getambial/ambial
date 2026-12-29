import "server-only";

import type {
  RecordBankTreatmentInput,
  ReverseBankExpenseInput,
  ReverseBankTreatmentInput,
} from "../../lib/treatments";
import { getDatabase } from "../database";
import { bankTreatmentStore } from "./store";

export { BankTreatmentError } from "./error";

export function recordBankTreatment(
  userId: string,
  companyId: string,
  input: RecordBankTreatmentInput,
) {
  return bankTreatmentStore(getDatabase()).recordTreatment(userId, companyId, input);
}

export function reverseBankTreatment(
  userId: string,
  companyId: string,
  input: ReverseBankTreatmentInput,
) {
  return bankTreatmentStore(getDatabase()).reverseTreatment(userId, companyId, input);
}

export function reverseBankExpense(
  userId: string,
  companyId: string,
  input: ReverseBankExpenseInput,
) {
  return bankTreatmentStore(getDatabase()).reverseExpense(userId, companyId, input);
}
