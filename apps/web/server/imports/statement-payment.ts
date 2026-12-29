import { deserializeMoney, type SerializedMoney } from "@ambial/core/money";

export function isStatementPayment(
  provider: string,
  type: string,
  amount: SerializedMoney,
): boolean {
  const positive = deserializeMoney(amount).minorUnits > 0n;
  if (!positive) return false;
  return (provider === "revolut" && type === "TOPUP") || (provider === "csv" && type === "CREDIT");
}
