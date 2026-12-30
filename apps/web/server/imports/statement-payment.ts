import { deserializeMoney, type SerializedMoney } from "@ambial/core/money";
import { isStandardBankProvider } from "../../lib/statement-import";

export function isStatementPayment(
  provider: string,
  type: string,
  amount: SerializedMoney,
): boolean {
  const positive = deserializeMoney(amount).minorUnits > 0n;
  if (!positive) return false;
  return (
    (provider === "revolut" && type === "TOPUP") ||
    (isStandardBankProvider(provider) && type === "CREDIT")
  );
}
