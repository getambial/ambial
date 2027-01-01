import { deserializeMoney } from "@ambial/core/money";
import { isStandardBankProvider } from "../../lib/statement-import";
import type { BankTreatmentKind } from "../../lib/treatments";
import { isFeeFreeWalletDebit, type MovementEvidence } from "./revolut/movement";

function isFeeFreeWalletCredit(row: Omit<MovementEvidence, "exchangeRate">): boolean {
  const { amount, paymentAmount, originalAmount, fee } = row;
  return (
    BigInt(amount.minorUnits) > 0n &&
    fee.minorUnits === "0" &&
    paymentAmount.currency === amount.currency &&
    paymentAmount.minorUnits === amount.minorUnits &&
    originalAmount.currency === amount.currency &&
    originalAmount.minorUnits === amount.minorUnits
  );
}

/**
 * Returns which non-expense, non-loan bank treatments a statement movement can take.
 * Keeps currency exchanges and zero movements excluded.
 */
export function eligibleBankTreatments(
  provider: string,
  row: MovementEvidence,
  syncedProviders?: readonly string[],
): BankTreatmentKind[] {
  const standard = isStandardBankProvider(provider, syncedProviders);
  if ((provider !== "revolut" && !standard) || row.type === "EXCHANGE") return [];
  const movement = deserializeMoney(row.amount).minorUnits;
  if (movement === 0n) return [];
  if (standard) {
    if (movement > 0n && row.type === "CREDIT" && isFeeFreeWalletCredit(row)) {
      return ["other-income", "expense-refund", "owner-capital"];
    }
    if (movement < 0n && row.type === "DEBIT" && isFeeFreeWalletDebit(row)) {
      return ["dividend", "owner-drawings", "tax-payment"];
    }
    return [];
  }
  if (movement > 0n) {
    if (row.exchangeRate !== null || !isFeeFreeWalletCredit(row)) return [];
    if (row.type === "CARD_REFUND" || row.type === "REFUND") {
      return ["expense-refund", "other-income"];
    }
    if (row.type === "TOPUP" || row.type === "TRANSFER") {
      return ["other-income", "expense-refund", "owner-capital"];
    }
    return [];
  }
  if (row.exchangeRate !== null || !isFeeFreeWalletDebit(row)) return [];
  if (row.type === "TRANSFER") {
    return ["dividend", "owner-drawings", "tax-payment"];
  }
  if (row.type === "CARD_PAYMENT") {
    return ["owner-drawings", "tax-payment"];
  }
  return [];
}

export function isIncomingCreditMovement(
  provider: string,
  row: MovementEvidence,
  syncedProviders?: readonly string[],
): boolean {
  return eligibleBankTreatments(provider, row, syncedProviders).some(
    (kind) => kind === "other-income" || kind === "expense-refund" || kind === "owner-capital",
  );
}
