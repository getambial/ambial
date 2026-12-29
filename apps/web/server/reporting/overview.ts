import {
  addMoney,
  createMoney,
  deserializeMoney,
  parseMoney,
  serializeMoney,
} from "@ambial/core/money";
import { reportPerformance } from "@ambial/core/reporting";
import type { ReportOverview, ReportPeriod } from "../../lib/reports";
import type { ExpenseMonth, SalesMonth } from "./queries";
import { walletSeries } from "./wallets";

export function overview(
  period: ReportPeriod,
  sales: SalesMonth[],
  expenses: ExpenseMonth[],
  observations: Parameters<typeof walletSeries>[0],
  pendingReviewCount: number,
): ReportOverview {
  const income = sales.map((row) => ({
    month: row.month,
    amount: serializeMoney(parseMoney(row.amount, row.currency)),
  }));
  const spending = expenses.map((row) => ({
    ...row,
    amount: { currency: row.currency, minorUnits: row.minor_units },
  }));
  const performance = reportPerformance(
    income.map((row) => row.amount),
    spending,
    observations.map((row) => row.currency),
  );
  const months = [
    ...income.map((row) => row.month),
    ...spending.map((row) => row.month),
    ...observations.map((row) => row.date.slice(0, 7)),
  ].sort();
  const monthly: ReportOverview["monthly"] = [];
  const incomeByMonth = new Map<string, typeof income>();
  const spendingByMonth = new Map<string, typeof spending>();
  for (const row of income) {
    const group = incomeByMonth.get(row.month) ?? [];
    group.push(row);
    incomeByMonth.set(row.month, group);
  }
  for (const row of spending) {
    const group = spendingByMonth.get(row.month) ?? [];
    group.push(row);
    spendingByMonth.set(row.month, group);
  }
  const first = months[0];
  const last = months.at(-1);
  if (first && last) {
    const date = new Date(`${first}-01T00:00:00Z`);
    while (date.toISOString().slice(0, 7) <= last) {
      const month = date.toISOString().slice(0, 7);
      monthly.push(
        ...reportPerformance(
          (incomeByMonth.get(month) ?? []).map((row) => row.amount),
          spendingByMonth.get(month) ?? [],
          performance.map((row) => row.currency),
        ).map(({ currency, income, expenses }) => ({ month, currency, income, expenses })),
      );
      if (month === last) break;
      date.setUTCMonth(date.getUTCMonth() + 1);
    }
  }
  return {
    period,
    performance,
    pendingReviewCount,
    monthly,
    spending: spendingByCategory(
      spending.map((row) => ({
        categoryId: row.category,
        categoryName: row.category_name,
        amount: row.amount,
      })),
    ),
    wallets: walletSeries(observations, period),
  };
}

export function spendingByCategory(rows: ReportOverview["spending"]): ReportOverview["spending"] {
  const categories = new Map<string, ReportOverview["spending"][number]>();
  for (const row of rows) {
    const key = JSON.stringify([row.categoryId, row.amount.currency]);
    const previous = categories.get(key);
    categories.set(key, {
      categoryId: row.categoryId,
      categoryName: row.categoryName,
      amount: serializeMoney(
        addMoney(
          previous ? deserializeMoney(previous.amount) : createMoney(0n, row.amount.currency),
          deserializeMoney(row.amount),
        ),
      ),
    });
  }
  return [...categories.values()].sort(
    (a, b) =>
      a.categoryId.localeCompare(b.categoryId) ||
      a.amount.currency.localeCompare(b.amount.currency),
  );
}
