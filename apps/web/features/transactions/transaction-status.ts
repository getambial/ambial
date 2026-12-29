import { t } from "@/i18n";
import type { ImportedStatementRow } from "@/lib/statement-import";

const labels = {
  "to-review": "transactions.toReview",
  unclassified: "transactions.unclassified",
  approved: "transactions.approved",
  matched: "transactions.matched",
  "stripe-payout": "transactions.stripePayout",
  "director-loan": "transactions.directorsLoan",
  "loan-repayment": "transactions.loanRepayment",
  "other-income": "transactions.otherIncome",
  "expense-refund": "transactions.expenseRefund",
  dividend: "transactions.dividend",
  "owner-drawings": "transactions.ownerDrawings",
  "owner-capital": "transactions.ownerCapital",
  "tax-payment": "transactions.taxPayment",
  imported: "transactions.imported",
} as const;

export type TransactionStatus = keyof typeof labels;

export function transactionStatus(row: ImportedStatementRow): TransactionStatus {
  if (row.directorLoanRepayment) return "loan-repayment";
  if (row.directorLoan) return "director-loan";
  if (row.matchedInvoice) return "matched";
  if (row.matchedStripePayout) return "stripe-payout";
  if (row.treatment) return row.treatment.kind;
  if (row.expenseCategory) return "approved";
  if (row.reviewable) return "to-review";
  if (row.paymentEligible || row.repaymentEligible || row.eligibleTreatments?.length)
    return "unclassified";
  return "imported";
}

export function statusLabel(status: TransactionStatus) {
  return t(labels[status]);
}

export function transactionStatusLabel(row: ImportedStatementRow) {
  return statusLabel(transactionStatus(row));
}

export function parseTransactionStatus(value: string | null): TransactionStatus | undefined {
  return value && Object.hasOwn(labels, value) ? (value as TransactionStatus) : undefined;
}
