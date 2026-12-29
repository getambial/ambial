export type LedgerValidationCode =
  | "invalid-account-id"
  | "duplicate-account-id"
  | "duplicate-account-code"
  | "invalid-account-type"
  | "invalid-normal-balance"
  | "invalid-currency"
  | "unknown-parent-account"
  | "parent-type-mismatch"
  | "parent-cycle"
  | "invalid-date"
  | "invalid-period"
  | "empty-entry-id"
  | "empty-description"
  | "insufficient-lines"
  | "unknown-account"
  | "archived-account"
  | "invalid-direction"
  | "currency-mismatch"
  | "non-positive-amount"
  | "unbalanced-entry"
  | "duplicate-entry-id"
  | "invalid-retained-earnings-account";

export class LedgerValidationError extends Error {
  constructor(
    public readonly code: LedgerValidationCode,
    message: string,
  ) {
    super(message);
    this.name = "LedgerValidationError";
  }
}
