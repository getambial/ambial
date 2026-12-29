export type FxValidationCode =
  | "invalid-currency"
  | "same-currency-rate"
  | "invalid-rate"
  | "invalid-date"
  | "duplicate-rate"
  | "missing-rate"
  | "invalid-max-age"
  | "invalid-rounding-mode"
  | "invalid-position"
  | "currency-mismatch"
  | "empty-position-id"
  | "duplicate-position-id";

export class FxValidationError extends Error {
  constructor(
    public readonly code: FxValidationCode,
    message: string,
  ) {
    super(message);
    this.name = "FxValidationError";
  }
}
