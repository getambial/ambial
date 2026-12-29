import { cardExpenseAmount } from "@ambial/core/expenses";
import { pairExchangeLegs } from "@ambial/core/exchanges";
import { previewLoanRepayment } from "@ambial/core/loans";
import { lineAmount } from "@ambial/core/invoices";
import { parseMoney, serializeMoney, type Money } from "@ambial/core/money";
import {
  balanceSheet,
  reportPerformance,
  valueCashBalances,
  valueProfitAndLoss,
} from "@ambial/core/reporting";

const income: Money = lineAmount(
  {
    id: "consulting",
    description: "Consulting",
    quantity: "1.5",
    unit: "hours",
    rate: "40.00",
  },
  "GBP",
);
const expense = cardExpenseAmount("card-payment", parseMoney("-12.50", "GBP"));
if (!expense) throw new Error("Expected an eligible expense.");

const [gbp] = reportPerformance(
  [serializeMoney(income)],
  [{ amount: serializeMoney(expense) }],
  ["GBP"],
);
if (gbp?.profit.minorUnits !== "4750") throw new Error("Expected GBP 47.50 in profit.");
if (pairExchangeLegs([]).size !== 0) throw new Error("Expected no exchange pairs.");
const repayment = previewLoanRepayment({
  balanceOnDate: income,
  lowestBalanceFromDate: income,
  withdrawal: parseMoney("-10", "GBP"),
});
if (!repayment.eligible || repayment.after.minorUnits !== "5000")
  throw new Error("Expected GBP 50.00 outstanding.");

const balances = balanceSheet(
  [
    {
      kind: "invoice",
      amount: serializeMoney(income),
      source: { kind: "invoice", id: "consulting", label: "Consulting", date: "2026-12-01" },
    },
  ],
  "GBP",
);
if (balances.find((line) => line.account === "receivables")?.amount.minorUnits !== "6000")
  throw new Error("Expected GBP 60.00 in receivables.");

const valuation = valueProfitAndLoss(
  [
    {
      id: "expense",
      kind: "personal-expense",
      date: "2026-04-25",
      amount: { currency: "EUR", minorUnits: "1000" },
    },
  ],
  "GBP",
  [
    {
      date: "2026-04-24",
      currency: "EUR",
      baseCurrency: "GBP",
      baseUnitsPerUnit: "0.8525",
      sourceUrl: "https://example.test/eur",
    },
  ],
);
if (valuation.expenses?.minorUnits !== "853")
  throw new Error("Reporting currency conversion failed.");

const cash = valueCashBalances(
  [
    { id: "sterling", amount: { currency: "GBP", minorUnits: "2000" } },
    { id: "euro", amount: { currency: "EUR", minorUnits: "4000" } },
  ],
  "2026-04-25",
  "GBP",
  [
    {
      date: "2026-04-24",
      currency: "EUR",
      baseCurrency: "GBP",
      baseUnitsPerUnit: "0.85",
      sourceUrl: "https://example.test/eur",
    },
  ],
);
if (cash.total?.minorUnits !== "5400") throw new Error("Expected GBP 54.00 across wallets.");
