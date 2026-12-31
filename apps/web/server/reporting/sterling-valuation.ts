import {
  MAX_RATE_AGE_DAYS,
  type ProfitAndLossEntry,
  type ValuationRateInput,
  valueProfitAndLoss,
} from "@ambial/core/reporting";
import { type ReportingCurrency, isEcbBackedCurrency } from "../../lib/currencies";
import type { ProfitAndLossReport } from "../../lib/reports";

const ECB_PIVOT_CURRENCIES = ["EUR"] as const;

export async function reportingValuation(
  report: Pick<ProfitAndLossReport, "issuedInvoices" | "approvedTransactions" | "otherIncome">,
  reportingCurrency: ReportingCurrency,
  readRates: (from: string, to: string) => Promise<readonly ValuationRateInput[]>,
) {
  const entries: ProfitAndLossEntry[] = [
    ...report.issuedInvoices.map(({ id, date, amount }) => ({
      kind: "invoice" as const,
      id,
      date,
      amount,
    })),
    ...(report.otherIncome ?? []).map(({ id, date, amount }) => ({
      kind: "other-income" as const,
      id,
      date,
      amount,
    })),
    ...report.approvedTransactions.map((row) => ({
      kind: row.personalExpenseId ? ("personal-expense" as const) : ("bank-expense" as const),
      id: row.personalExpenseId ?? row.transactionId,
      date: row.date,
      amount: row.amount,
    })),
  ];
  const dates = entries
    .filter(
      (row) =>
        isEcbBackedCurrency(row.amount.currency) && row.amount.currency !== reportingCurrency,
    )
    .map((row) => row.date)
    .sort();
  const first = dates[0],
    last = dates.at(-1);
  let rates: readonly ValuationRateInput[] = [];
  if (first && last) {
    const from = new Date(`${first}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - MAX_RATE_AGE_DAYS);
    rates = await readRates(
      from.getUTCFullYear() < 1 ? "0001-01-01" : from.toISOString().slice(0, 10),
      last,
    );
  }
  return valueProfitAndLoss(entries, reportingCurrency, rates, {
    maxAgeDays: MAX_RATE_AGE_DAYS,
    pivotCurrencies: ECB_PIVOT_CURRENCIES,
  });
}

export function sterlingValuation(
  report: Pick<ProfitAndLossReport, "issuedInvoices" | "approvedTransactions" | "otherIncome">,
  readRates: (from: string, to: string) => Promise<readonly ValuationRateInput[]>,
) {
  return reportingValuation(report, "GBP", readRates);
}
