"use server";

import { revalidatePath } from "next/cache";
import { t } from "@/i18n";
import type {
  PersonalExpense,
  RecordPersonalExpenseInput,
  ReversePersonalExpenseInput,
} from "@/lib/personal-expenses";
import { DirectorLoanError } from "@/server/director-loans";
import {
  PersonalExpenseError,
  recordPersonalExpense,
  reversePersonalExpense,
} from "@/server/personal-expenses";
import { attachPersonalReceipt, ReceiptError, unlinkPersonalReceipt } from "@/server/receipts";
import { getUser } from "@/server/session";

export async function recordPersonalExpenseAction(
  companyId: string,
  input: RecordPersonalExpenseInput,
): Promise<{ data: PersonalExpense } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    const expense = await recordPersonalExpense(user.id, companyId, input);
    refreshPersonalExpenses(companyId);
    return { data: expense };
  } catch (error) {
    return {
      error:
        error instanceof PersonalExpenseError ||
        error instanceof DirectorLoanError ||
        error instanceof ReceiptError
          ? error.message
          : t("transactions.personalExpenseSaveUncertain"),
    };
  }
}

export async function attachPersonalReceiptAction(
  companyId: string,
  receiptId: string,
  expenseId: string,
): Promise<{ success: true } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    await attachPersonalReceipt(user.id, companyId, receiptId, expenseId);
    revalidatePath(`/app/companies/${companyId}/documents`);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    return { success: true };
  } catch (error) {
    return {
      error:
        error instanceof ReceiptError ? error.message : t("transactions.personalReceiptLinkFailed"),
    };
  }
}

export async function unlinkPersonalReceiptAction(
  companyId: string,
  receiptId: string,
  expenseId: string,
): Promise<{ success: true } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    await unlinkPersonalReceipt(user.id, companyId, receiptId, expenseId);
    revalidatePath(`/app/companies/${companyId}/documents`);
    revalidatePath(`/app/companies/${companyId}/transactions`);
    return { success: true };
  } catch (error) {
    return {
      error: error instanceof ReceiptError ? error.message : t("personal.unlinkFailed"),
    };
  }
}

function refreshPersonalExpenses(companyId: string) {
  const base = `/app/companies/${companyId}`;
  for (const suffix of [
    "",
    "/reports",
    "/reports/profit-and-loss",
    "/reports/balance-sheet",
    "/reports/director-loans",
    "/transactions",
    "/documents",
  ]) {
    revalidatePath(base + suffix);
  }
}

export async function reversePersonalExpenseAction(
  companyId: string,
  input: ReversePersonalExpenseInput,
): Promise<{ success: true } | { error: string }> {
  const user = await getUser();
  if (!user) return { error: t("transactions.expenseSessionEnded") };
  try {
    await reversePersonalExpense(user.id, companyId, input);
    refreshPersonalExpenses(companyId);
    return { success: true };
  } catch (error) {
    return {
      error: error instanceof PersonalExpenseError ? error.message : t("personal.reversalFailed"),
    };
  }
}
