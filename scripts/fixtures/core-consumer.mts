import { createCountryPackRegistry } from "@ambial/core/country";
import { cardExpenseAmount } from "@ambial/core/expenses";
import { pairExchangeLegs } from "@ambial/core/exchanges";
import {
  convertMoney,
  createFxRateTable,
  realizedFxFromTable,
  realizedFxGainLoss,
  tryConvertMoney,
  unrealizedFxRevaluation,
} from "@ambial/core/fx";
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
import {
  invoiceNetAmount,
  invoiceTaxAmount,
  invoiceTaxSummary,
  invoiceTotals,
  lineAmount,
  validateBillingCustomer,
  validateInvoiceTerms,
} from "@ambial/core/invoices";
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
import {
  calculateDocumentTax,
  calculateLineTax,
  createTaxRate,
  createTaxSchedule,
  parseTaxPercentage,
  summarizeTaxPeriod,
} from "@ambial/core/tax";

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

const euBuyer = validateBillingCustomer({
  id: "buyer-nl-1",
  name: "Van Dijk BV",
  addressLine1: "Keizersgracht 100",
  addressLine2: "",
  city: "Amsterdam",
  postalCode: "1015 AA",
  country: "Netherlands",
  email: "ap@vandijk.example",
  vatNumber: " NL123456789B01 ",
  companyNumber: " 12345678 ",
});
if (euBuyer.vatNumber !== "NL123456789B01" || euBuyer.companyNumber !== "12345678") {
  throw new Error("Expected BillingCustomer to preserve vatNumber and companyNumber.");
}
const kwdInvoice = validateInvoiceTerms({
  customer: euBuyer.name,
  buyer: euBuyer,
  description: "Kuwait advisory",
  amount: "0.000",
  currency: "KWD",
  issueDate: "2026-04-01",
  dueDate: "2026-04-15",
  sections: [
    {
      id: "s1",
      title: "Advisory",
      lines: [{ id: "l1", description: "Advisory", quantity: "1", unit: "day", rate: "12.345" }],
    },
  ],
});
if (kwdInvoice.amount !== "12.345" || kwdInvoice.currency !== "KWD") {
  throw new Error("Expected exact 3-decimal KWD invoice validation.");
}
const processorBs = balanceSheet(
  [
    {
      kind: "processor-payout-net",
      amount: { currency: "JPY", minorUnits: "5000" },
      walletId: "main-jpy",
      source: { kind: "transaction", id: "tx-1", label: "Payout", date: "2026-04-01" },
    },
  ],
  "JPY",
);
if (processorBs.find((l) => l.account === "cash")?.amount.minorUnits !== "5000") {
  throw new Error("Expected processor-payout-net cash balance in JPY.");
}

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
      amount: serializeMoney(parseMoney("72.00", "GBP")),
      taxAmount: serializeMoney(parseMoney("12.00", "GBP")),
      source: { kind: "invoice", id: "consulting", label: "Consulting", date: "2026-12-01" },
    },
  ],
  "GBP",
);
if (
  balances.find((line) => line.account === "receivables")?.amount.minorUnits !== "7200" ||
  balances.find((line) => line.account === "tax-payable")?.amount.minorUnits !== "1200" ||
  balances.find((line) => line.account === "earnings")?.amount.minorUnits !== "6000"
)
  throw new Error("Expected GBP 72.00 receivable split into GBP 60.00 earnings and GBP 12.00 tax.");

const soleTraderBalances = balanceSheet(
  [
    {
      kind: "owner-capital",
      amount: serializeMoney(parseMoney("100.00", "GBP")),
      source: { kind: "transaction", id: "cap-1", label: "Owner capital", date: "2026-12-01" },
    },
    {
      kind: "owner-drawings",
      amount: serializeMoney(parseMoney("40.00", "GBP")),
      source: { kind: "transaction", id: "draw-1", label: "Owner drawings", date: "2026-12-02" },
    },
  ],
  "GBP",
);
if (
  soleTraderBalances.length !== 3 ||
  soleTraderBalances.find((line) => line.account === "cash")?.amount.minorUnits !== "6000" ||
  soleTraderBalances.find((line) => line.account === "owner-capital")?.amount.minorUnits !==
    "10000" ||
  soleTraderBalances.find((line) => line.account === "owner-drawings")?.amount.minorUnits !==
    "-4000"
)
  throw new Error("Expected balanced sole trader owner capital and drawings.");

const creditedBalances = balanceSheet(
  [
    {
      kind: "invoice",
      customerId: "cust-a",
      amount: serializeMoney(parseMoney("120.00", "GBP")),
      taxAmount: serializeMoney(parseMoney("20.00", "GBP")),
      source: { kind: "invoice", id: "inv-c", label: "INV-001", date: "2026-12-01" },
    },
    {
      kind: "invoice-payment",
      customerId: "cust-a",
      amount: serializeMoney(parseMoney("120.00", "GBP")),
      source: { kind: "transaction", id: "tx-c", label: "Payment", date: "2026-12-02" },
    },
    {
      kind: "credit-note",
      customerId: "cust-a",
      amount: serializeMoney(parseMoney("120.00", "GBP")),
      taxAmount: serializeMoney(parseMoney("20.00", "GBP")),
      source: { kind: "invoice", id: "cn-c", label: "CN-001", date: "2026-12-03" },
    },
    {
      kind: "invoice",
      customerId: "cust-b",
      amount: serializeMoney(parseMoney("50.00", "GBP")),
      source: { kind: "invoice", id: "inv-b", label: "INV-002", date: "2026-12-04" },
    },
  ],
  "GBP",
);
if (
  creditedBalances.length !== 5 ||
  creditedBalances.find((line) => line.account === "cash")?.amount.minorUnits !== "12000" ||
  creditedBalances.find((line) => line.account === "receivables")?.amount.minorUnits !== "5000" ||
  creditedBalances.find((line) => line.account === "customer-credits")?.amount.minorUnits !==
    "12000" ||
  creditedBalances.find((line) => line.account === "tax-payable")?.amount.minorUnits !== "0" ||
  creditedBalances.find((line) => line.account === "earnings")?.amount.minorUnits !== "5000"
)
  throw new Error("Expected separate receivables and customer-credits across customers.");
const refundedBalances = balanceSheet(
  [
    {
      kind: "credit-note",
      customerId: "cust-a",
      amount: serializeMoney(parseMoney("120.00", "GBP")),
      source: { kind: "invoice", id: "cn-r", label: "CN-002", date: "2026-12-03" },
    },
    {
      kind: "customer-refund",
      customerId: "cust-a",
      amount: serializeMoney(parseMoney("120.00", "GBP")),
      source: { kind: "transaction", id: "ref-r", label: "Refund", date: "2026-12-04" },
    },
  ],
  "GBP",
);
if (
  refundedBalances.length !== 3 ||
  refundedBalances.find((line) => line.account === "receivables")?.amount.minorUnits !== "0" ||
  refundedBalances.find((line) => line.account === "overdraft")?.amount.minorUnits !== "12000" ||
  refundedBalances.find((line) => line.account === "earnings")?.amount.minorUnits !== "-12000"
)
  throw new Error("Expected customer-refund to settle customer-credits.");

const taxedInvoice = validateInvoiceTerms({
  customer: "Example Client",
  description: "Consulting",
  amount: "0.00",
  currency: "GBP",
  issueDate: "2026-12-01",
  dueDate: "2026-12-15",
  sections: [
    {
      id: "s1",
      title: "Services",
      lines: [
        {
          id: "consulting",
          description: "Consulting",
          quantity: "1.5",
          unit: "hours",
          rate: "40.00",
          tax: {
            rateId: "std-20",
            code: "STD20",
            name: "Standard 20%",
            percentage: "20",
            treatment: "standard",
          },
        },
      ],
    },
  ],
});
if (
  taxedInvoice.amount !== "72.00" ||
  invoiceNetAmount(taxedInvoice).minorUnits !== 6000n ||
  invoiceTaxAmount(taxedInvoice).minorUnits !== 1200n ||
  invoiceTaxSummary(taxedInvoice)?.totalTax.minorUnits !== 1200n
)
  throw new Error("Expected taxed invoice to derive net, tax and gross totals.");
const taxedTotals = invoiceTotals(
  { ...taxedInvoice, issuedAt: "2026-12-01T10:00:00Z" },
  "2026-12-05",
);
if (taxedTotals.issuedIncome.minorUnits !== 6000n || taxedTotals.outstanding.minorUnits !== 7200n)
  throw new Error("Expected net issuedIncome and gross outstanding on taxed invoice.");

const valuation = valueProfitAndLoss(
  [
    {
      id: "expense",
      kind: "personal-expense",
      date: "2026-04-25",
      amount: { currency: "EUR", minorUnits: "1000" },
    },
    {
      id: "usd-sale",
      kind: "invoice",
      date: "2026-04-25",
      amount: { currency: "USD", minorUnits: "100000000" },
    },
  ],
  "GBP",
  [
    {
      date: "2026-04-24",
      from: "EUR",
      to: "GBP",
      rate: "0.83413",
      source: "https://example.test/ecb",
    },
    {
      date: "2026-04-24",
      from: "EUR",
      to: "USD",
      rate: "1.0801",
      source: "https://example.test/ecb",
    },
  ],
  { pivotCurrencies: ["EUR"] },
);
if (
  valuation.expenses?.minorUnits !== "834" ||
  valuation.income?.minorUnits !== "77227109" ||
  valuation.entries[1]?.rate?.method !== "triangulated"
)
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
      from: "EUR",
      to: "GBP",
      rate: "0.85",
      source: "https://example.test/eur",
    },
  ],
  { pivotCurrencies: ["EUR"] },
);
if (cash.total?.minorUnits !== "5400") throw new Error("Expected GBP 54.00 across wallets.");

const schedule = createTaxSchedule([
  { id: "std", code: "STD20", name: "Standard 20%", percentage: "20", treatment: "standard" },
  {
    id: "rc",
    code: "RC20",
    name: "Reverse Charge 20%",
    percentage: "20",
    treatment: "reverse-charge",
  },
]);
const stdRate = schedule.get("std");
const rcRate = schedule.get("rc");
if (!stdRate || !rcRate) throw new Error("Expected tax rates.");
const saleLine = calculateLineTax({ amount: parseMoney("100.00", "GBP"), rate: stdRate });
const docTax = calculateDocumentTax({
  currency: "GBP",
  lines: [
    { id: "l1", amount: parseMoney("100.00", "GBP"), rate: stdRate },
    { id: "l2", amount: parseMoney("50.00", "GBP"), rate: rcRate },
  ],
});
if (docTax.totalGross.minorUnits !== 17000n || docTax.totalReverseChargeTax.minorUnits !== 1000n) {
  throw new Error("Expected exact document tax totals.");
}
const periodSummary = summarizeTaxPeriod(
  [{ id: "s1", date: "2026-04-10", direction: "sale", ...saleLine }],
  { from: "2026-04-01", to: "2026-06-30" },
);
if (periodSummary.byCurrency[0]?.netTaxPayable.minorUnits !== 2000n) {
  throw new Error("Expected GBP 20.00 net tax payable.");
}

const fxTable = createFxRateTable([
  { date: "2026-01-10", from: "EUR", to: "GBP", rate: "0.85" },
  { date: "2026-03-31", from: "EUR", to: "GBP", rate: "0.90" },
  { date: "2026-03-31", from: "EUR", to: "USD", rate: "1.125" },
]);
const converted = convertMoney(fxTable, parseMoney("100.00", "USD"), "GBP", "2026-03-31", {
  pivotCurrencies: ["EUR"],
});
if (converted.converted.minorUnits !== 8000n) {
  throw new Error("Expected triangulated GBP 80.00.");
}
const realized = realizedFxFromTable(fxTable, {
  position: "receivable",
  amount: parseMoney("1000.00", "EUR"),
  functionalCurrency: "GBP",
  bookingDate: "2026-01-10",
  settlementDate: "2026-03-31",
});
if (realized.gainLoss.minorUnits !== 5000n) throw new Error("Expected GBP 50.00 realized FX gain.");
const reval = unrealizedFxRevaluation(
  fxTable,
  [
    {
      id: "eur-wallet",
      side: "asset",
      foreignBalance: parseMoney("1000.00", "EUR"),
      carryingValue: parseMoney("850.00", "GBP"),
    },
  ],
  { asOf: "2026-03-31", functionalCurrency: "GBP" },
);
if (reval.totalGainLoss.minorUnits !== 5000n)
  throw new Error("Expected GBP 50.00 unrealized FX gain.");
if (tryConvertMoney(fxTable, parseMoney("10", "JPY"), "GBP", "2026-03-31") !== null)
  throw new Error("Expected null for missing JPY rate.");
if (
  realizedFxGainLoss({
    position: "payable",
    bookedValue: parseMoney("850.00", "GBP"),
    settledValue: parseMoney("830.00", "GBP"),
  }).gainLoss.minorUnits !== 2000n
)
  throw new Error("Expected GBP 20.00 payable FX gain.");
if (
  parseTaxPercentage(
    createTaxRate({ id: "t", code: "T", name: "T", percentage: "7.5", treatment: "reduced" })
      .percentage,
  ).numerator !== 75n
)
  throw new Error("Expected exact fractional tax percentage.");

const registry = createCountryPackRegistry([
  {
    countryCode: "XX",
    name: "Example",
    defaultCurrency: "GBP",
    defaultLocale: "en-GB",
    defaultFiscalYearEnd: { month: 12, day: 31 },
    taxSystem: "vat",
    entityTypes: [
      {
        id: "std",
        label: "Standard",
        defaultChartOfAccounts: () => chart,
        defaultFiscalYearEnd: { month: 4, day: 5 },
        capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
        modules: ["xx:entity-tool"],
      },
    ],
    taxSchedule: schedule,
    fields: [
      {
        id: "postcode",
        scope: "party-address",
        label: "Postcode",
        normalize: (v) => v.trim().toUpperCase(),
        validate: (v) => ({ valid: true, normalized: v.trim().toUpperCase() }),
      },
    ],
    modules: ["xx:vat-return"],
  },
]);
if (
  !registry.has("XX") ||
  !registry.hasModule("XX", "xx:vat-return") ||
  !registry.hasModule("XX", "xx:entity-tool", "std") ||
  registry.getDefaultFiscalYearEnd("XX")?.month !== 12 ||
  registry.getDefaultFiscalYearEnd("XX", "std")?.month !== 4 ||
  registry.getDefaultFiscalYearEnd("XX", "std")?.day !== 5
) {
  throw new Error("Expected XX country pack, modules, and fiscal year end in registry.");
}
