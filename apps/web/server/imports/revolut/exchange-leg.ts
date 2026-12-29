import type { ExchangeLeg } from "@ambial/core/exchanges";
import type { SerializedStatementRow } from "../../../lib/statement-import";

export function revolutExchangeLeg(id: string, row: SerializedStatementRow): ExchangeLeg | null {
  if (row.type !== "EXCHANGE") return null;
  return {
    id,
    provider: "revolut",
    reference: row.transactionId,
    completedDate: row.completedDate,
    amount: row.amount,
    paymentAmount: row.paymentAmount,
    originalAmount: row.originalAmount,
  };
}
