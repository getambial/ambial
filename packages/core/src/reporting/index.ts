import { expensePerformance } from "../expenses/index.ts";
import {
  addMoney,
  type Currency,
  createMoney,
  deserializeMoney,
  type Money,
  type SerializedMoney,
  serializeMoney,
} from "../money/index.ts";

export { type BalanceEvent, type BalanceLine, balanceSheet } from "./balance-sheet.ts";
export {
  MAX_RATE_AGE_DAYS,
  type ProfitAndLossEntry,
  type ReportingRate,
  type ValuationOptions,
  type ValuationRateInput,
  type ValuedProfitAndLoss,
  type ValuedProfitAndLossEntry,
  valueProfitAndLoss,
  valueCashBalances,
} from "./valuation.ts";

export function reportPerformance(
  issuedSales: SerializedMoney[],
  approvedExpenses: { amount: SerializedMoney }[],
  walletCurrencies: Currency[],
) {
  const sales = totalsByCurrency(issuedSales);
  const expenses = totalsByCurrency(approvedExpenses.map(({ amount }) => amount));
  const currencies = new Set([...sales.keys(), ...expenses.keys(), ...walletCurrencies]);
  return [...currencies].sort().map((currency) => {
    const zero = createMoney(0n, currency);
    const totals = expensePerformance(sales.get(currency) ?? zero, expenses.get(currency) ?? zero);
    return {
      currency,
      income: serializeMoney(totals.income),
      expenses: serializeMoney(totals.expenses),
      profit: serializeMoney(totals.profit),
    };
  });
}

function totalsByCurrency(amounts: readonly SerializedMoney[]) {
  const totals = new Map<Currency, Money>();
  for (const amount of amounts) {
    const value = deserializeMoney(amount);
    const previous = totals.get(value.currency);
    totals.set(value.currency, previous ? addMoney(previous, value) : value);
  }
  return totals;
}
