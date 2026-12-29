export type InvoiceValidationCode =
  | "quantity-decimal"
  | "quantity-positive"
  | "sections-required"
  | "section-title-required"
  | "lines-required"
  | "line-description-required"
  | "line-unit-text"
  | "customer-name-required"
  | "description-required"
  | "currency-unsupported"
  | "customer-name-mismatch"
  | "issue-date-invalid"
  | "due-date-invalid"
  | "due-date-before-issue"
  | "invoice-changed"
  | "billing-details-text"
  | "company-name-required"
  | "company-details-text"
  | "payment-terms-invalid"
  | "customer-required"
  | "logo-format"
  | "logo-size"
  | "rate-negative"
  | "amount-nonpositive"
  | "billing-party-required"
  | "billing-address-required"
  | "billing-email-invalid";

export class InvoiceValidationError extends Error {
  constructor(
    public readonly code: InvoiceValidationCode,
    message: string,
    public readonly values: Readonly<Record<string, string | number>> = {},
  ) {
    super(message);
    this.name = "InvoiceValidationError";
  }
}
