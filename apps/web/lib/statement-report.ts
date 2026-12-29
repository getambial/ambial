import type { Currency, SerializedMoney } from "@ambial/core/money";
import type { StatementProvider } from "./statement-import";

export type StatementReportRow = {
  provider?: StatementProvider;
  account: string;
  currency: Currency;
  firstDate: string;
  lastDate: string;
  rowCount: number;
  moneyIn: SerializedMoney;
  moneyOut: SerializedMoney;
  opening: SerializedMoney | null;
  closing: SerializedMoney | null;
};
