import { cardExpenseAmount } from "@ambial/core/expenses";
import { pairExchangeLegs } from "@ambial/core/exchanges";
import {
  accountLedger,
  balanceSheet as ledgerBalanceSheet,
  createChartOfAccounts,
  createClosingEntry,
  createJournalEntry,
  incomeStatement,
  reverseJournalEntry,
  trialBalance,
} from "@ambial/core/ledger";
import { previewLoanRepayment } from "@ambial/core/loans";
import { lineAmount } from "@ambial/core/invoices";
import {
  allocateMoney,
  moneyDecimal,
  multiplyMoney,
  parseMoney,
  serializeMoney,
  type Money,
} from "@ambial/core/money";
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

const thirds = allocateMoney(parseMoney("100.00", "CAD"), [1, 1, 1]);
if (thirds.map(moneyDecimal).join(",") !== "33.34,33.33,33.33")
  throw new Error("Expected penny-exact allocation in CAD.");
if (moneyDecimal(parseMoney("1500", "JPY")) !== "1500")
  throw new Error("Expected zero-decimal JPY formatting.");
if (moneyDecimal(multiplyMoney(parseMoney("100.00", "GBP"), "0.20")) !== "20.00")
  throw new Error("Expected exact VAT multiplication.");

const chart = createChartOfAccounts([
  { id: "bank", code: "1000", name: "Bank", type: "asset", currency: "GBP" },
  { id: "retained", code: "3100", name: "Retained Earnings", type: "equity" },
  { id: "sales", code: "4000", name: "Sales", type: "income" },
  {
    id: "discounts",
    code: "4010",
    name: "Sales Discounts",
    type: "income",
    normalBalance: "debit",
  },
]);
const je = createJournalEntry(chart, {
  id: "je-1",
  date: "2026-12-01",
  description: "Consulting sale with discount",
  lines: [
    { accountId: "bank", direction: "debit", amount: parseMoney("55.00", "GBP") },
    { accountId: "discounts", direction: "debit", amount: parseMoney("5.00", "GBP") },
    { accountId: "sales", direction: "credit", amount: income },
  ],
});
if (!trialBalance(chart, [je], "2026-12-31").byCurrency[0]?.balanced)
  throw new Error("Expected balanced trial balance.");
if (!ledgerBalanceSheet(chart, [je], "2026-12-31").byCurrency[0]?.balanced)
  throw new Error("Expected balanced ledger balance sheet.");
if (
  incomeStatement(chart, [je], { from: "2026-01-01", to: "2026-12-31" }).byCurrency[0]?.netIncome
    .minorUnits !== 5500n
)
  throw new Error("Expected net income of GBP 55.00 after contra-income discount.");
if (accountLedger(chart, [je], "discounts").byCurrency[0]?.closingBalance.minorUnits !== 500n)
  throw new Error("Expected positive normal balance on contra-income ledger.");
const close = createClosingEntry(chart, [je], {
  id: "je-close",
  date: "2026-12-31",
  retainedEarningsAccountId: "retained",
});
if (!close?.isClosing) throw new Error("Expected closing journal entry.");
const closeRev = reverseJournalEntry(chart, close, { id: "je-close-rev", date: "2026-12-31" });
if (!closeRev.isClosing) throw new Error("Expected closing reversal to preserve isClosing.");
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
