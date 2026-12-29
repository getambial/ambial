import type { ImportedStatementRow } from "@/lib/statement-import";

export function canReviewExpense(row: ImportedStatementRow): boolean {
  return row.reviewable && !row.expenseCategory && row.expenseAmount !== null;
}

export function needsTransactionReview(row: ImportedStatementRow): boolean {
  return (
    canReviewExpense(row) ||
    row.paymentEligible === true ||
    Boolean(
      row.eligibleTreatments?.some(
        (kind) => kind === "other-income" || kind === "expense-refund" || kind === "owner-capital",
      ),
    )
  );
}
