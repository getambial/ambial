import { isStandardBankProvider } from "../../lib/statement-import";
import { isFeeFreeWalletDebit, type MovementEvidence } from "./revolut/movement";

export function isStatementLoanRepayment(
  provider: string,
  row: Omit<MovementEvidence, "exchangeRate">,
  syncedProviders?: readonly string[],
): boolean {
  if (!isFeeFreeWalletDebit(row)) return false;
  if (provider === "revolut") return row.type === "TRANSFER" || row.type === "CARD_PAYMENT";
  if (isStandardBankProvider(provider, syncedProviders)) return row.type === "DEBIT";
  return false;
}
