import type { Money } from "@ambial/core/money";

export type StatementRow = {
  rowNumber: number;
  account: string;
  transactionId: string;
  type: string;
  completedDate: string;
  description: string;
  reference: string;
  amount: Money;
  paymentAmount: Money;
  originalAmount: Money;
  fee: Money;
  balance: Money;
  balanceMissing?: boolean;
  exchangeRate: string | null;
};
