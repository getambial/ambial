import type { SerializedStatementRow } from "../../../lib/statement-import";

export type MovementEvidence = Pick<
  SerializedStatementRow,
  "type" | "exchangeRate" | "amount" | "paymentAmount" | "originalAmount" | "fee"
>;

export function isFeeFreeWalletDebit(row: Omit<MovementEvidence, "exchangeRate">): boolean {
  const { amount, paymentAmount, originalAmount, fee } = row;
  return (
    BigInt(amount.minorUnits) < 0n &&
    fee.minorUnits === "0" &&
    paymentAmount.currency === amount.currency &&
    paymentAmount.minorUnits === amount.minorUnits &&
    originalAmount.currency === amount.currency &&
    originalAmount.minorUnits === amount.minorUnits
  );
}

export function revolutExpenseKind(row: MovementEvidence) {
  if (row.type === "CARD_PAYMENT") return "card-payment";
  if (row.type === "FEE") return "bank-fee";
  if (row.type === "TRANSFER" && row.exchangeRate === null && isFeeFreeWalletDebit(row))
    return "bank-transfer";
  return "other";
}
