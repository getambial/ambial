import type { BalanceLine, ReportingRate, ValuedProfitAndLoss } from "@ambial/core/reporting";
import type { Currency, SerializedMoney } from "@ambial/core/money";
import { type DateRange, isValidDateRange, monthRange } from "./date-range";
import type { ApprovedExpense } from "./expenses";
import type { StatementReportRow } from "./statement-report";

export type ReportPeriod = DateRange;

export type DirectorLoanTotals = {
  lent: SerializedMoney;
  paidPersonally?: SerializedMoney;
  repaid: SerializedMoney;
  owed: SerializedMoney;
  overpaid?: SerializedMoney;
};

export type BalanceSheetIssue =
  | "multiple-currencies"
  | "opening-balance"
  | "unreviewed"
  | "unsupported"
  | "statement-gap";

export type CashValuation = {
  currency: Currency;
  asOf: string;
  total: SerializedMoney | null;
  missingCount: number;
  wallets: {
    id: string;
    provider: string;
    account: string;
    amount: SerializedMoney | null;
    observedDate: string | null;
    converted: SerializedMoney | null;
    rate: ReportingRate | null;
    issue: "missing-balance" | "unsupported-currency" | "ambiguous-balance" | "missing-rate" | null;
  }[];
};

export type BalanceSheetResult = {
  currencies: Currency[];
  issues: BalanceSheetIssue[];
  lines: BalanceLine[];
  cashValuation?: CashValuation;
};

export type CompanyReport = {
  period: ReportPeriod;
  performance: {
    currency: Currency;
    income: SerializedMoney;
    expenses: SerializedMoney;
    profit: SerializedMoney;
  }[];
  directorLoanTotals: DirectorLoanTotals[];
  bankStatements: StatementReportRow[];
  approvedTransactions: ApprovedExpense[];
  pendingReviewCount: number;
  balanceSheet: BalanceSheetResult;
};

export type ProfitAndLossReport = Pick<
  CompanyReport,
  "performance" | "approvedTransactions" | "pendingReviewCount"
> & {
  valuation: ValuedProfitAndLoss | null;
  issuedInvoices: { id: string; number: string; date: string; amount: SerializedMoney }[];
  otherIncome?: {
    id: string;
    description: string;
    note?: string;
    date: string;
    amount: SerializedMoney;
  }[];
  spending: ReportOverview["spending"];
};

export type ReportOverview = Pick<
  CompanyReport,
  "period" | "performance" | "pendingReviewCount"
> & {
  monthly: {
    month: string;
    currency: Currency;
    income: SerializedMoney;
    expenses: SerializedMoney;
  }[];
  spending: { categoryId: string; categoryName: string; amount: SerializedMoney }[];
  wallets: {
    walletId?: string;
    account: string;
    currency: Currency;
    points: { date: string; balance: SerializedMoney | null; observedDate: string | null }[];
  }[];
};

type DateParam = string | string[] | undefined;
export type ReportQuery = { month?: DateParam; from?: DateParam; to?: DateParam };

export function reportPeriod({ month, from, to }: ReportQuery, today: string): ReportPeriod | null {
  if (from !== undefined || to !== undefined) {
    if (month !== undefined || typeof from !== "string" || typeof to !== "string") return null;
    return isValidDateRange({ from, to }, today) ? { from, to } : null;
  }
  if (Array.isArray(month)) return null;
  return monthRange(month ?? today.slice(0, 7), today);
}
