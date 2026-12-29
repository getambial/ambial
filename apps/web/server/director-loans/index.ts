import "server-only";
import type {
  PreviewDirectorLoanRepaymentInput,
  RecordDirectorLoanRepaymentInput,
} from "../../lib/loan-repayments";
import { getDatabase } from "../database";
import {
  directorLoanStore,
  type RecordDirectorLoanInput,
  type ReverseDirectorLoanInput,
} from "./store";

export { DirectorLoanError } from "./store";

export function recordDirectorLoan(
  userId: string,
  companyId: string,
  input: RecordDirectorLoanInput,
) {
  return directorLoanStore(getDatabase()).recordDirectorLoan(userId, companyId, input);
}

export function recordDirectorLoans(
  userId: string,
  companyId: string,
  items: RecordDirectorLoanInput[],
) {
  return directorLoanStore(getDatabase()).recordDirectorLoans(userId, companyId, items);
}

export function listDirectorLoanTotals(userId: string, companyId: string, asOf: string) {
  return directorLoanStore(getDatabase()).listDirectorLoanTotals(userId, companyId, asOf);
}

export function listDirectorLoanBalances(userId: string, companyId: string, asOf: string) {
  return directorLoanStore(getDatabase()).listDirectorLoanBalances(userId, companyId, asOf);
}

export function previewDirectorLoanRepayment(
  userId: string,
  companyId: string,
  input: PreviewDirectorLoanRepaymentInput,
) {
  return directorLoanStore(getDatabase()).previewDirectorLoanRepayment(userId, companyId, input);
}

export function recordDirectorLoanRepayment(
  userId: string,
  companyId: string,
  input: RecordDirectorLoanRepaymentInput,
) {
  return directorLoanStore(getDatabase()).recordDirectorLoanRepayment(userId, companyId, input);
}

export function loadDirectorLoanReport(userId: string, companyId: string, asOf: string) {
  return directorLoanStore(getDatabase()).loadDirectorLoanReport(userId, companyId, asOf);
}

export function reverseDirectorLoanAdvance(
  userId: string,
  companyId: string,
  input: ReverseDirectorLoanInput,
) {
  return directorLoanStore(getDatabase()).reverseDirectorLoanAdvance(userId, companyId, input);
}

export function reverseDirectorLoanRepayment(
  userId: string,
  companyId: string,
  input: ReverseDirectorLoanInput,
) {
  return directorLoanStore(getDatabase()).reverseDirectorLoanRepayment(userId, companyId, input);
}
