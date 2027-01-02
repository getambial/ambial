import { expenseAmount } from "@ambial/core/expenses";
import { deserializeMoney, type Money } from "@ambial/core/money";
import { isStandardBankProvider } from "../../lib/statement-import";
import {
  isFeeFreeWalletDebit,
  type MovementEvidence,
  revolutExpenseKind,
} from "./revolut/movement";

export function statementExpenseAmount(
  provider: string,
  row: MovementEvidence,
  syncedProviders?: readonly string[],
): Money | null {
  if (provider === "revolut") {
    return expenseAmount(revolutExpenseKind(row), deserializeMoney(row.amount));
  }
  if (
    isStandardBankProvider(provider, syncedProviders) &&
    row.type === "DEBIT" &&
    isFeeFreeWalletDebit(row)
  ) {
    return expenseAmount("bank-transfer", deserializeMoney(row.amount));
  }
  return null;
}
