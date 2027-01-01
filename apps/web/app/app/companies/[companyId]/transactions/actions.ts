"use server";

import { t } from "@/i18n";

import { revalidatePath } from "next/cache";
import type { ApplyBankRuleBatchInput, BankRule, BankRuleInput } from "@/lib/bank-rules";
import type {
  ChangeExpenseCategoriesInput,
  RecordExpenseInput,
  RecordExpensesInput,
} from "@/lib/expenses";
import type {
  DirectorLoanRepaymentPreview,
  PreviewDirectorLoanRepaymentInput,
  RecordDirectorLoanRepaymentInput,
} from "@/lib/loan-repayments";
import type { MatchPaymentInput, PaymentCandidate } from "@/lib/payments";
import type {
  MatchStripePayoutInput,
  ReverseStripePayoutMatchInput,
  StripePayoutCandidate,
} from "@/lib/stripe-payouts";
import type {
  RecordBankTreatmentInput,
  ReverseBankExpenseInput,
  ReverseBankTreatmentInput,
} from "@/lib/treatments";
import {
  applyBankRuleBatch,
  BankRuleError,
  createBankRule,
  deleteBankRule,
  reorderBankRules,
  updateBankRule,
} from "@/server/bank-rules";
import {
  DirectorLoanError,
  previewDirectorLoanRepayment,
  recordDirectorLoan,
  recordDirectorLoans,
  recordDirectorLoanRepayment,
  reverseDirectorLoanAdvance,
  reverseDirectorLoanRepayment,
} from "@/server/director-loans";
import {
  changeExpenseCategories,
  ExpenseStoreError,
  recordExpense,
  recordExpenses,
} from "@/server/expenses";
import {
  listPaymentCandidates,
  matchPayment,
  PaymentMatchError,
  reversePaymentMatch,
} from "@/server/payments";
import { getUser } from "@/server/session";
import {
  listStripePayoutCandidates,
  matchStripePayout,
  reverseStripePayoutMatch,
  StripePayoutError,
} from "@/server/stripe-payouts";
import {
  BankTreatmentError,
  recordBankTreatment,
  reverseBankExpense,
  reverseBankTreatment,
} from "@/server/treatments";

type ApprovalResult = { success: true } | { error: string };

function refreshCompanyReports(companyId: string) {
  const company = `/app/companies/${companyId}`;
  revalidatePath(`${company}/reports`);
  revalidatePath(`${company}/reports/profit-and-loss`);
  revalidatePath(`${company}/reports/balance-sheet`);
  revalidatePath(`${company}/reports/vat-return`);
  revalidatePath(`${company}/reports/director-loans`);
  revalidatePath(`${company}/reports/bank-statements`);
  revalidatePath(company);
}

async function approve(
  companyId: string,
  operation: (userId: string) => Promise<unknown>,
  fallback: string,
): Promise<ApprovalResult> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    await operation(user.id);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return { error: error instanceof ExpenseStoreError ? error.message : fallback };
  }
}

export async function approveExpenseAction(companyId: string, input: RecordExpenseInput) {
  return approve(
    companyId,
    async (userId) => {
      if (
        !input ||
        typeof input.transactionId !== "string" ||
        typeof input.evidenceHash !== "string" ||
        typeof input.category !== "string" ||
        !input.category.trim() ||
        typeof input.categoryName !== "string" ||
        !input.categoryName.trim()
      )
        throw new ExpenseStoreError("validation", t("transactions.expenseCategoryRequired"));
      return recordExpense(userId, companyId, input);
    },
    t("transactions.expenseApprovalFailed"),
  );
}

export async function approveExpensesAction(companyId: string, input: RecordExpensesInput) {
  return approve(
    companyId,
    (userId) => recordExpenses(userId, companyId, input),
    t("transactions.bulkApprovalUncertain"),
  );
}

export async function changeExpenseCategoriesAction(
  companyId: string,
  input: ChangeExpenseCategoriesInput,
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    await changeExpenseCategories(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof ExpenseStoreError
      ? { error: error.message, stale: true }
      : { error: t("transactions.categoryChangeUncertain") };
  }
}

export async function listPaymentCandidatesAction(
  companyId: string,
  transactionId: string,
): Promise<{ data: PaymentCandidate[] } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.paymentSessionEnded") };
  try {
    return { data: await listPaymentCandidates(user.id, companyId, transactionId) };
  } catch (error) {
    return {
      error:
        error instanceof PaymentMatchError ? error.message : t("transactions.invoicesLoadFailed"),
    };
  }
}

export async function matchPaymentAction(
  companyId: string,
  input: MatchPaymentInput,
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.paymentSessionEnded") };
  try {
    await matchPayment(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof PaymentMatchError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.paymentMatchUncertain") };
  }
}

export async function recordDirectorLoanAction(
  companyId: string,
  input: { transactionId: string; evidenceHash: string; approvalId: string; partyId?: string },
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.loanSessionEnded") };
  try {
    await recordDirectorLoan(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof DirectorLoanError
      ? { error: error.message, stale: error.code === "conflict" }
      : {
          error: t("transactions.loanConfirmationUncertain"),
        };
  }
}

export async function recordDirectorLoansAction(
  companyId: string,
  items: { transactionId: string; evidenceHash: string; approvalId: string; partyId?: string }[],
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.loanSessionEnded") };
  try {
    await recordDirectorLoans(user.id, companyId, items);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof DirectorLoanError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.loanConfirmationUncertain") };
  }
}

export async function previewDirectorLoanRepaymentAction(
  companyId: string,
  input: PreviewDirectorLoanRepaymentInput,
): Promise<{ data: DirectorLoanRepaymentPreview } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.repaymentReviewSessionEnded") };
  try {
    return { data: await previewDirectorLoanRepayment(user.id, companyId, input) };
  } catch (error) {
    return error instanceof DirectorLoanError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.repaymentLoadFailed") };
  }
}

export async function recordDirectorLoanRepaymentAction(
  companyId: string,
  input: RecordDirectorLoanRepaymentInput,
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.repaymentSessionEnded") };
  try {
    await recordDirectorLoanRepayment(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof DirectorLoanError
      ? { error: error.message, stale: error.code === "conflict" }
      : {
          error: t("transactions.repaymentConfirmationUncertain"),
        };
  }
}

export async function recordBankTreatmentAction(
  companyId: string,
  input: RecordBankTreatmentInput,
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.treatmentSessionEnded") };
  try {
    await recordBankTreatment(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof BankTreatmentError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.treatmentConfirmationUncertain") };
  }
}

export async function reverseBankTreatmentAction(
  companyId: string,
  input: ReverseBankTreatmentInput,
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.treatmentSessionEnded") };
  try {
    await reverseBankTreatment(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof BankTreatmentError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.reversalUncertain") };
  }
}

export async function reverseBankExpenseAction(
  companyId: string,
  input: ReverseBankExpenseInput,
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.treatmentSessionEnded") };
  try {
    await reverseBankExpense(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof BankTreatmentError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.reversalUncertain") };
  }
}

export async function listStripePayoutCandidatesAction(
  companyId: string,
  transactionId: string,
): Promise<{ data: StripePayoutCandidate[] } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.treatmentSessionEnded") };
  try {
    return { data: await listStripePayoutCandidates(user.id, companyId, transactionId) };
  } catch (error) {
    return {
      error:
        error instanceof StripePayoutError
          ? error.message
          : t("transactions.stripePayoutsLoadFailed"),
    };
  }
}

export async function matchStripePayoutAction(
  companyId: string,
  input: MatchStripePayoutInput,
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.treatmentSessionEnded") };
  try {
    await matchStripePayout(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    revalidatePath(`/app/companies/${companyId}/bank-accounts/stripe`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof StripePayoutError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.stripePayoutMatchUncertain") };
  }
}

export async function reverseStripePayoutMatchAction(
  companyId: string,
  input: ReverseStripePayoutMatchInput,
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.treatmentSessionEnded") };
  try {
    await reverseStripePayoutMatch(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    revalidatePath(`/app/companies/${companyId}/bank-accounts/stripe`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof StripePayoutError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.reversalUncertain") };
  }
}

export async function reversePaymentMatchAction(
  companyId: string,
  input: { transactionId: string; evidenceHash: string; matchId: string; reason: string },
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.paymentSessionEnded") };
  try {
    await reversePaymentMatch(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    revalidatePath(`/app/companies/${companyId}/invoices`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof PaymentMatchError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.reversalUncertain") };
  }
}

export async function reverseDirectorLoanAction(
  companyId: string,
  input: { transactionId: string; evidenceHash: string; reason: string; recordId: string },
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.loanSessionEnded") };
  try {
    await reverseDirectorLoanAdvance(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof DirectorLoanError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.reversalUncertain") };
  }
}

export async function reverseDirectorLoanRepaymentAction(
  companyId: string,
  input: { transactionId: string; evidenceHash: string; reason: string; recordId: string },
): Promise<{ success: true } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.loanSessionEnded") };
  try {
    await reverseDirectorLoanRepayment(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return { success: true };
  } catch (error) {
    return error instanceof DirectorLoanError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.reversalUncertain") };
  }
}

export async function createBankRuleAction(
  companyId: string,
  input: BankRuleInput,
): Promise<{ data: BankRule } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    const data = await createBankRule(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    return { data };
  } catch (error) {
    return {
      error: error instanceof BankRuleError ? error.message : t("transactions.bankRuleSaveFailed"),
    };
  }
}

export async function updateBankRuleAction(
  companyId: string,
  ruleId: string,
  input: BankRuleInput,
): Promise<{ data: BankRule } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    const data = await updateBankRule(user.id, companyId, ruleId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    return { data };
  } catch (error) {
    return {
      error: error instanceof BankRuleError ? error.message : t("transactions.bankRuleSaveFailed"),
    };
  }
}

export async function deleteBankRuleAction(
  companyId: string,
  ruleId: string,
): Promise<{ success: true } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    await deleteBankRule(user.id, companyId, ruleId);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    return { success: true };
  } catch (error) {
    return {
      error:
        error instanceof BankRuleError ? error.message : t("transactions.bankRuleDeleteFailed"),
    };
  }
}

export async function reorderBankRulesAction(
  companyId: string,
  orderedRuleIds: string[],
): Promise<{ data: BankRule[] } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    const data = await reorderBankRules(user.id, companyId, orderedRuleIds);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    return { data };
  } catch (error) {
    return {
      error:
        error instanceof BankRuleError ? error.message : t("transactions.bankRuleReorderFailed"),
    };
  }
}

export async function applyBankRuleBatchAction(
  companyId: string,
  input: ApplyBankRuleBatchInput,
): Promise<{ recordedCount: number } | { error: string; stale?: boolean }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    const result = await applyBankRuleBatch(user.id, companyId, input);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    refreshCompanyReports(companyId);
    return result;
  } catch (error) {
    return error instanceof BankRuleError
      ? { error: error.message, stale: error.code === "conflict" }
      : { error: t("transactions.bulkApprovalUncertain") };
  }
}
