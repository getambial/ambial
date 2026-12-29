export type TaxValidationCode =
  | "invalid-tax-rate-id"
  | "duplicate-tax-rate-id"
  | "duplicate-tax-rate-code"
  | "invalid-tax-treatment"
  | "invalid-tax-percentage"
  | "invalid-tax-mode"
  | "invalid-rounding-strategy"
  | "invalid-rounding-mode"
  | "currency-mismatch"
  | "invalid-direction"
  | "invalid-date"
  | "invalid-period"
  | "empty-entry-id"
  | "duplicate-entry-id";

export class TaxValidationError extends Error {
  constructor(
    public readonly code: TaxValidationCode,
    message: string,
  ) {
    super(message);
    this.name = "TaxValidationError";
  }
}
