import { InvoiceValidationError } from "./validation-error.ts";

export function invoiceDueDate(issueDate: string, paymentTermsDays = 0): string {
  if (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0 || paymentTermsDays > 365) {
    throw new InvoiceValidationError(
      "payment-terms-invalid",
      "Enter payment terms from 0 to 365 days.",
    );
  }
  const date = new Date(`${issueDate}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(issueDate) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== issueDate
  ) {
    throw new InvoiceValidationError("issue-date-invalid", "Enter a valid issue date.");
  }
  date.setUTCDate(date.getUTCDate() + paymentTermsDays);
  const result = date.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result))
    throw new InvoiceValidationError("due-date-invalid", "Enter a valid due date.");
  return result;
}
