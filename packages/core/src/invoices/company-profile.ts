import { InvoiceValidationError } from "./validation-error.ts";
export const MAX_COMPANY_LOGO_BYTES = 96 * 1024;

export function validateCompanyLogo(value: string): string {
  if (typeof value !== "string")
    throw new InvoiceValidationError("logo-format", "Choose a PNG or JPEG logo.");
  if (!value) return "";
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]*={0,2})$/.exec(value);
  const mime = match?.[1];
  const encoded = match?.[2];
  if (!encoded || encoded.length % 4 !== 0)
    throw new InvoiceValidationError("logo-format", "Choose a PNG or JPEG logo.");
  if (encoded.length > Math.ceil(MAX_COMPANY_LOGO_BYTES / 3) * 4) {
    throw new InvoiceValidationError("logo-size", "Choose a logo smaller than 96 KB.");
  }
  let decoded: string;
  try {
    decoded = atob(encoded);
  } catch {
    throw new InvoiceValidationError("logo-format", "Choose a PNG or JPEG logo.");
  }
  if (decoded.length > MAX_COMPANY_LOGO_BYTES) {
    throw new InvoiceValidationError("logo-size", "Choose a logo smaller than 96 KB.");
  }
  const png = "\x89PNG\r\n\x1a\n";
  const valid =
    mime === "png"
      ? decoded.startsWith(png)
      : decoded.startsWith("\xff\xd8\xff") && decoded.endsWith("\xff\xd9");
  if (!valid) throw new InvoiceValidationError("logo-format", "Choose a PNG or JPEG logo.");
  return value;
}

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
