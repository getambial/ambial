export default {
  unavailable: "Personal expense or company not found.",
  approvalRequired: "Review the personal expense before confirming it.",
  supplierRequired: "Enter a supplier name between 1 and 200 characters.",
  purposeRequired: "Explain the business purpose in 1 to 1000 characters.",
  dateInvalid: "Choose a valid expense date on or before today.",
  amountInvalid: "Enter an amount greater than zero in GBP, EUR or USD.",
  categoryRequired: "Choose an expense category and review it again.",
  receiptInvalid: "Choose a receipt from this company or continue without one.",
  receiptUsed:
    "The receipt is already linked. Reload and review its existing expense or transaction.",
  approvalChanged:
    "This confirmation was already used for different expense details. Review the expense again.",
  reversalReasonRequired: "Explain why you are reversing this expense in 1 to 1000 characters.",
  reversalAmountChanged: "The expense amount has changed. Reload and review it again.",
  alreadyReversed: "This personal expense has already been reversed. Reload to review it.",
  reversedReceipt: "This personal expense has been reversed. Choose another expense.",
} as const;
