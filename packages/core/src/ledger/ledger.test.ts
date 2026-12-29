import { describe, expect, it } from "vitest";
import { moneyDecimal, parseMoney } from "../money/index.ts";
import {
  LedgerValidationError,
  accountLedger,
  balanceSheet,
  createChartOfAccounts,
  createClosingEntry,
  createJournalEntry,
  incomeStatement,
  normalBalanceOf,
  reverseJournalEntry,
  trialBalance,
} from "./index.ts";

function expectLedgerErrorCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(LedgerValidationError);
    expect((error as LedgerValidationError).code).toBe(code);
    return;
  }
  throw new Error(`Expected LedgerValidationError(${code}) to be thrown`);
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const standardChart = createChartOfAccounts([
  { id: "bank-gbp", code: "1000", name: "Bank GBP", type: "asset", currency: "GBP" },
  { id: "bank-eur", code: "1010", name: "Bank EUR", type: "asset", currency: "EUR" },
  { id: "bank-jpy", code: "1020", name: "Bank JPY", type: "asset", currency: "JPY" },
  { id: "ar", code: "1100", name: "Accounts Receivable", type: "asset" },
  { id: "fx-clearing", code: "1990", name: "FX Clearing", type: "asset" },
  { id: "dla", code: "2300", name: "Director Loan Account", type: "liability" },
  { id: "share-capital", code: "3000", name: "Share Capital", type: "equity" },
  { id: "retained-earnings", code: "3100", name: "Retained Earnings", type: "equity" },
  { id: "sales", code: "4000", name: "Sales Revenue", type: "income" },
  { id: "software", code: "5100", name: "Software & Hosting", type: "expense" },
  { id: "fees", code: "5200", name: "Payment Processing Fees", type: "expense" },
  { id: "travel", code: "5300", name: "Travel", type: "expense" },
  { id: "legacy-expense", code: "5999", name: "Legacy Expense", type: "expense", archived: true },
]);

describe("chart of accounts", () => {
  it("computes standard normal balances and sorts accounts by code", () => {
    expect(normalBalanceOf("asset")).toBe("debit");
    expect(normalBalanceOf("expense")).toBe("debit");
    expect(normalBalanceOf("liability")).toBe("credit");
    expect(normalBalanceOf("equity")).toBe("credit");
    expect(normalBalanceOf("income")).toBe("credit");
    expect(standardChart.accounts[0]?.code).toBe("1000");
    expect(standardChart.getByCode("4000")?.id).toBe("sales");
    expect(standardChart.listByType("equity").map((a) => a.id)).toEqual([
      "share-capital",
      "retained-earnings",
    ]);
  });

  it("rejects duplicate ids/codes, type mismatches, dangling parents, and hierarchy cycles", () => {
    expect(() =>
      createChartOfAccounts([
        { id: "a", code: "1000", name: "A", type: "asset" },
        { id: "a", code: "1001", name: "B", type: "asset" },
      ]),
    ).toThrow(LedgerValidationError);

    expect(() =>
      createChartOfAccounts([
        { id: "a", code: "1000", name: "A", type: "asset" },
        { id: "b", code: "1000", name: "B", type: "asset" },
      ]),
    ).toThrow(LedgerValidationError);

    expect(() =>
      createChartOfAccounts([
        { id: "a", code: "1000", name: "A", type: "asset", parentId: "missing" },
      ]),
    ).toThrow(/Parent account not found/);

    expect(() =>
      createChartOfAccounts([
        { id: "a", code: "1000", name: "A", type: "asset" },
        { id: "b", code: "2000", name: "B", type: "liability", parentId: "a" },
      ]),
    ).toThrow(/cannot have parent/);

    expect(() =>
      createChartOfAccounts([
        { id: "a", code: "1000", name: "A", type: "asset", parentId: "b" },
        { id: "b", code: "1001", name: "B", type: "asset", parentId: "a" },
      ]),
    ).toThrow(/cycle/);
  });
});

describe("double-entry journal entries", () => {
  it("rejects unbalanced entries, invalid dates, archived accounts, and currency mismatches", () => {
    expect(() =>
      createJournalEntry(standardChart, {
        id: "je-1",
        date: "2026-01-10",
        description: "Unbalanced",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("100.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("99.99", "GBP") },
        ],
      }),
    ).toThrow(/unbalanced in GBP/);

    expect(() =>
      createJournalEntry(standardChart, {
        id: "je-2",
        date: "2026-02-29",
        description: "Bad date",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("10.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("10.00", "GBP") },
        ],
      }),
    ).toThrow(/YYYY-MM-DD/);

    expect(() =>
      createJournalEntry(standardChart, {
        id: "je-3",
        date: "2026-01-10",
        description: "Wrong account currency",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("10.00", "EUR") },
          { accountId: "sales", direction: "credit", amount: parseMoney("10.00", "EUR") },
        ],
      }),
    ).toThrow(/requires GBP/);

    expect(() =>
      createJournalEntry(standardChart, {
        id: "je-4",
        date: "2026-01-10",
        description: "Archived account",
        lines: [
          { accountId: "legacy-expense", direction: "debit", amount: parseMoney("10.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("10.00", "GBP") },
        ],
      }),
    ).toThrow(/archived account/);
  });

  it("reverses entries immutably even if an account was archived afterward", () => {
    const activeChart = createChartOfAccounts([
      { id: "bank", code: "1000", name: "Bank", type: "asset" },
      { id: "old", code: "5000", name: "Old Expense", type: "expense" },
    ]);
    const original = createJournalEntry(activeChart, {
      id: "je-orig",
      date: "2026-03-01",
      description: "Hosting",
      lines: [
        { accountId: "old", direction: "debit", amount: parseMoney("50.00", "GBP") },
        { accountId: "bank", direction: "credit", amount: parseMoney("50.00", "GBP") },
      ],
    });
    const archivedChart = createChartOfAccounts([
      { id: "bank", code: "1000", name: "Bank", type: "asset" },
      { id: "old", code: "5000", name: "Old Expense", type: "expense", archived: true },
    ]);

    const reversal = reverseJournalEntry(archivedChart, original, {
      id: "je-rev",
      date: "2026-03-05",
    });
    expect(reversal.reversesEntryId).toBe("je-orig");

    const tb = trialBalance(archivedChart, [original, reversal], "2026-03-31");
    expect(tb.byCurrency[0]?.balanced).toBe(true);
    expect(tb.byCurrency[0]?.rows.every((r) => r.balance.minorUnits === 0n)).toBe(true);
  });
});

describe("end-to-end multi-currency company year through trial balance, P&L, balance sheet, and period close", () => {
  it("keeps every financial statement reconciled before and after year-end close across GBP, EUR, and JPY", () => {
    const entries = [
      // 1. Founder share capital & GBP opening cash
      createJournalEntry(standardChart, {
        id: "je-01-capital",
        date: "2026-01-01",
        description: "Share capital issued",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("100.00", "GBP") },
          { accountId: "share-capital", direction: "credit", amount: parseMoney("100.00", "GBP") },
        ],
      }),
      // 2. Director loan advance (£2,000 GBP)
      createJournalEntry(standardChart, {
        id: "je-02-dla-advance",
        date: "2026-01-05",
        description: "Director loan advance",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("2000.00", "GBP") },
          { accountId: "dla", direction: "credit", amount: parseMoney("2000.00", "GBP") },
        ],
      }),
      // 3. Issue consulting invoice (£5,000 GBP) -> AR + Sales
      createJournalEntry(standardChart, {
        id: "je-03-inv-001",
        date: "2026-02-10",
        description: "Invoice INV-001",
        reference: "INV-001",
        lines: [
          { accountId: "ar", direction: "debit", amount: parseMoney("5000.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("5000.00", "GBP") },
        ],
      }),
      // 4. Customer settles INV-001
      createJournalEntry(standardChart, {
        id: "je-04-inv-001-paid",
        date: "2026-02-20",
        description: "Payment for INV-001",
        reference: "INV-001",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("5000.00", "GBP") },
          { accountId: "ar", direction: "credit", amount: parseMoney("5000.00", "GBP") },
        ],
      }),
      // 5. Stripe payout: £970 net cash + £30 Stripe fees = £1,000 gross sales
      createJournalEntry(standardChart, {
        id: "je-05-stripe",
        date: "2026-03-15",
        description: "Stripe payout po_123",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("970.00", "GBP") },
          { accountId: "fees", direction: "debit", amount: parseMoney("30.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("1000.00", "GBP") },
        ],
      }),
      // 6. Software expense (£450 GBP)
      createJournalEntry(standardChart, {
        id: "je-06-software",
        date: "2026-04-01",
        description: "Cloud hosting",
        lines: [
          { accountId: "software", direction: "debit", amount: parseMoney("450.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("450.00", "GBP") },
        ],
      }),
      // 7. Multi-currency FX exchange (£1,000 GBP -> €1,180 EUR) balanced per currency via FX Clearing
      createJournalEntry(standardChart, {
        id: "je-07-fx",
        date: "2026-05-01",
        description: "Exchange GBP to EUR at 1.18",
        lines: [
          { accountId: "fx-clearing", direction: "debit", amount: parseMoney("1000.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("1000.00", "GBP") },
          { accountId: "bank-eur", direction: "debit", amount: parseMoney("1180.00", "EUR") },
          { accountId: "fx-clearing", direction: "credit", amount: parseMoney("1180.00", "EUR") },
        ],
      }),
      // 8. EUR software expense (€180 EUR)
      createJournalEntry(standardChart, {
        id: "je-08-eur-hosting",
        date: "2026-05-10",
        description: "Hetzner EU",
        lines: [
          { accountId: "software", direction: "debit", amount: parseMoney("180.00", "EUR") },
          { accountId: "bank-eur", direction: "credit", amount: parseMoney("180.00", "EUR") },
        ],
      }),
      // 9. Zero-decimal JPY travel paid from director loan account (¥15,000)
      createJournalEntry(standardChart, {
        id: "je-09-jpy-travel",
        date: "2026-06-01",
        description: "Tokyo train pass",
        lines: [
          { accountId: "travel", direction: "debit", amount: parseMoney("15000", "JPY") },
          { accountId: "dla", direction: "credit", amount: parseMoney("15000", "JPY") },
        ],
      }),
      // 10. Partial director loan repayment (£500 GBP)
      createJournalEntry(standardChart, {
        id: "je-10-dla-repay",
        date: "2026-09-01",
        description: "Director loan repayment",
        lines: [
          { accountId: "dla", direction: "debit", amount: parseMoney("500.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("500.00", "GBP") },
        ],
      }),
    ];

    // Check Bank GBP account ledger running balance (period filter)
    const bankLedger = accountLedger(standardChart, entries, "bank-gbp", {
      from: "2026-03-01",
      to: "2026-12-31",
    });
    const gbpBank = bankLedger.byCurrency[0];
    if (!gbpBank) throw new Error("Expected GBP bank ledger");
    expect(gbpBank.currency).toBe("GBP");
    expect(moneyDecimal(gbpBank.openingBalance)).toBe("7100.00"); // 100 + 2000 + 5000
    expect(moneyDecimal(gbpBank.closingBalance)).toBe("6120.00"); // 7100 + 970 - 450 - 1000 - 500

    // Check Trial Balance across all 3 currencies
    const tb = trialBalance(standardChart, entries, "2026-12-31");
    expect(tb.byCurrency.map((c) => c.currency)).toEqual(["EUR", "GBP", "JPY"]);
    for (const c of tb.byCurrency) {
      expect(c.balanced).toBe(true);
      expect(c.totalDebits.minorUnits).toBe(c.totalCredits.minorUnits);
    }

    // Check Income Statement (P&L)
    const pnl = incomeStatement(standardChart, entries, {
      from: "2026-01-01",
      to: "2026-12-31",
    });
    const gbpPnl = pnl.byCurrency.find((c) => c.currency === "GBP");
    if (!gbpPnl) throw new Error("Expected GBP P&L");
    expect(moneyDecimal(gbpPnl.totalIncome)).toBe("6000.00");
    expect(moneyDecimal(gbpPnl.totalExpenses)).toBe("480.00");
    expect(moneyDecimal(gbpPnl.netIncome)).toBe("5520.00");

    const jpyPnl = pnl.byCurrency.find((c) => c.currency === "JPY");
    if (!jpyPnl) throw new Error("Expected JPY P&L");
    expect(moneyDecimal(jpyPnl.totalExpenses)).toBe("15000");
    expect(moneyDecimal(jpyPnl.netIncome)).toBe("-15000");

    // Check Balance Sheet BEFORE year-end close
    const bsBefore = balanceSheet(standardChart, entries, "2026-12-31");
    for (const c of bsBefore.byCurrency) {
      expect(c.balanced).toBe(true);
    }
    const gbpBsBefore = bsBefore.byCurrency.find((c) => c.currency === "GBP");
    if (!gbpBsBefore) throw new Error("Expected GBP balance sheet");
    // Assets: Bank GBP 6120 + FX Clearing 1000 = 7120
    // Liabilities: DLA 1500
    // Equity: Share Capital 100 + Current Earnings 5520 = 5620
    // 7120 === 1500 + 5620
    expect(moneyDecimal(gbpBsBefore.totalAssets)).toBe("7120.00");
    expect(moneyDecimal(gbpBsBefore.totalLiabilities)).toBe("1500.00");
    expect(moneyDecimal(gbpBsBefore.currentEarnings)).toBe("5520.00");
    expect(moneyDecimal(gbpBsBefore.totalEquity)).toBe("5620.00");

    // Post Year-End Closing Entry
    const closing = createClosingEntry(standardChart, entries, {
      id: "je-close-2026",
      date: "2026-12-31",
      retainedEarningsAccountId: "retained-earnings",
    });
    if (!closing) throw new Error("Expected closing entry");
    expect(closing.isClosing).toBe(true);

    const closedEntries = [...entries, closing];

    // Balance Sheet AFTER close: currentEarnings is 0, Retained Earnings holds £5,520, still balanced!
    const bsAfter = balanceSheet(standardChart, closedEntries, "2026-12-31");
    const gbpBsAfter = bsAfter.byCurrency.find((c) => c.currency === "GBP");
    if (!gbpBsAfter) throw new Error("Expected post-close GBP balance sheet");
    expect(gbpBsAfter.balanced).toBe(true);
    expect(moneyDecimal(gbpBsAfter.currentEarnings)).toBe("0.00");
    const retainedLine = gbpBsAfter.equity.find((e) => e.account.id === "retained-earnings");
    if (!retainedLine) throw new Error("Expected retained earnings line");
    expect(moneyDecimal(retainedLine.amount)).toBe("5520.00");
    expect(moneyDecimal(gbpBsAfter.totalEquity)).toBe("5620.00");

    // P&L for 2026 STILL shows £5,520 net income (closing entries excluded by default)
    const pnlAfterClose = incomeStatement(standardChart, closedEntries, {
      from: "2026-01-01",
      to: "2026-12-31",
    });
    const gbpPnlAfter = pnlAfterClose.byCurrency.find((c) => c.currency === "GBP");
    if (!gbpPnlAfter) throw new Error("Expected post-close GBP P&L");
    expect(moneyDecimal(gbpPnlAfter.netIncome)).toBe("5520.00");

    // Calling createClosingEntry again is idempotent (nothing left to close)
    expect(
      createClosingEntry(standardChart, closedEntries, {
        id: "je-close-2026-again",
        date: "2026-12-31",
        retainedEarningsAccountId: "retained-earnings",
      }),
    ).toBeNull();
  });
});

describe("contra-accounts across all five account types", () => {
  const contraChart = createChartOfAccounts([
    { id: "bank", code: "1000", name: "Bank GBP", type: "asset", currency: "GBP" },
    { id: "equipment", code: "1500", name: "Computer Equipment", type: "asset" },
    {
      id: "accum-depr",
      code: "1510",
      name: "Accumulated Depreciation",
      type: "asset",
      normalBalance: "credit",
    },
    { id: "note-payable", code: "2100", name: "Notes Payable", type: "liability" },
    {
      id: "note-discount",
      code: "2110",
      name: "Discount on Notes Payable",
      type: "liability",
      normalBalance: "debit",
    },
    { id: "share-capital", code: "3000", name: "Share Capital", type: "equity" },
    { id: "retained-earnings", code: "3100", name: "Retained Earnings", type: "equity" },
    {
      id: "dividends",
      code: "3200",
      name: "Dividends Declared",
      type: "equity",
      normalBalance: "debit",
    },
    { id: "sales", code: "4000", name: "Sales", type: "income" },
    {
      id: "sales-discounts",
      code: "4010",
      name: "Sales Discounts",
      type: "income",
      normalBalance: "debit",
    },
    { id: "software", code: "5100", name: "Software", type: "expense" },
    {
      id: "supplier-rebates",
      code: "5110",
      name: "Supplier Rebates",
      type: "expense",
      normalBalance: "credit",
    },
    { id: "depreciation", code: "5400", name: "Depreciation Expense", type: "expense" },
  ]);

  it("nets contra-accounts in P&L, balance sheet, and closing entries while preserving normal ledger balances", () => {
    const entries = [
      // Share capital £2,000
      createJournalEntry(contraChart, {
        id: "c-1",
        date: "2026-01-01",
        description: "Share capital",
        lines: [
          { accountId: "bank", direction: "debit", amount: parseMoney("2000.00", "GBP") },
          { accountId: "share-capital", direction: "credit", amount: parseMoney("2000.00", "GBP") },
        ],
      }),
      // Buy equipment £1,000 cash
      createJournalEntry(contraChart, {
        id: "c-2",
        date: "2026-01-10",
        description: "Buy laptop",
        lines: [
          { accountId: "equipment", direction: "debit", amount: parseMoney("1000.00", "GBP") },
          { accountId: "bank", direction: "credit", amount: parseMoney("1000.00", "GBP") },
        ],
      }),
      // Issue £500 note payable at £20 discount (£480 cash received)
      createJournalEntry(contraChart, {
        id: "c-3",
        date: "2026-01-15",
        description: "Issue discounted note",
        lines: [
          { accountId: "bank", direction: "debit", amount: parseMoney("480.00", "GBP") },
          { accountId: "note-discount", direction: "debit", amount: parseMoney("20.00", "GBP") },
          { accountId: "note-payable", direction: "credit", amount: parseMoney("500.00", "GBP") },
        ],
      }),
      // Sale £1,000 with £50 sales discount (£950 cash received)
      createJournalEntry(contraChart, {
        id: "c-4",
        date: "2026-02-01",
        description: "Invoice paid with early-payment discount",
        lines: [
          { accountId: "bank", direction: "debit", amount: parseMoney("950.00", "GBP") },
          { accountId: "sales-discounts", direction: "debit", amount: parseMoney("50.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("1000.00", "GBP") },
        ],
      }),
      // Software £300 paid, then £40 supplier rebate received
      createJournalEntry(contraChart, {
        id: "c-5",
        date: "2026-03-01",
        description: "Annual software",
        lines: [
          { accountId: "software", direction: "debit", amount: parseMoney("300.00", "GBP") },
          { accountId: "bank", direction: "credit", amount: parseMoney("300.00", "GBP") },
        ],
      }),
      createJournalEntry(contraChart, {
        id: "c-6",
        date: "2026-03-10",
        description: "Supplier rebate",
        lines: [
          { accountId: "bank", direction: "debit", amount: parseMoney("40.00", "GBP") },
          {
            accountId: "supplier-rebates",
            direction: "credit",
            amount: parseMoney("40.00", "GBP"),
          },
        ],
      }),
      // Depreciation £200
      createJournalEntry(contraChart, {
        id: "c-7",
        date: "2026-12-31",
        description: "Annual depreciation",
        lines: [
          { accountId: "depreciation", direction: "debit", amount: parseMoney("200.00", "GBP") },
          { accountId: "accum-depr", direction: "credit", amount: parseMoney("200.00", "GBP") },
        ],
      }),
      // Dividends £300 (contra-equity)
      createJournalEntry(contraChart, {
        id: "c-8",
        date: "2026-12-31",
        description: "Interim dividend",
        lines: [
          { accountId: "dividends", direction: "debit", amount: parseMoney("300.00", "GBP") },
          { accountId: "bank", direction: "credit", amount: parseMoney("300.00", "GBP") },
        ],
      }),
    ];

    // Account ledgers for all 5 contra-accounts show positive normal balances in their own direction
    for (const [id, expected] of [
      ["accum-depr", "200.00"],
      ["note-discount", "20.00"],
      ["dividends", "300.00"],
      ["sales-discounts", "50.00"],
      ["supplier-rebates", "40.00"],
    ] as const) {
      const ledger = accountLedger(contraChart, entries, id);
      expect(moneyDecimal(must(ledger.byCurrency[0], `${id} ledger`).closingBalance)).toBe(
        expected,
      );
    }

    // Trial balance stays balanced and shows each contra-account positively in its normal direction
    const tb = trialBalance(contraChart, entries, "2026-12-31");
    expect(tb.byCurrency[0]?.balanced).toBe(true);
    const deprRow = must(
      tb.byCurrency[0]?.rows.find((r) => r.account.id === "accum-depr"),
      "accum-depr trial balance row",
    );
    expect(moneyDecimal(deprRow.netCredit)).toBe("200.00");
    expect(moneyDecimal(deprRow.balance)).toBe("200.00");
    const discountRow = must(
      tb.byCurrency[0]?.rows.find((r) => r.account.id === "sales-discounts"),
      "sales-discounts trial balance row",
    );
    expect(moneyDecimal(discountRow.netDebit)).toBe("50.00");
    expect(moneyDecimal(discountRow.balance)).toBe("50.00");

    // Income Statement: Sales 1000 - Discounts 50 = 950; Expenses: Software 300 - Rebates 40 + Depr 200 = 460; Net = 490
    const pnl = incomeStatement(contraChart, entries, { from: "2026-01-01", to: "2026-12-31" });
    const gbpPnl = must(pnl.byCurrency[0], "GBP P&L");
    expect(
      moneyDecimal(
        must(
          gbpPnl.income.find((i) => i.account.id === "sales-discounts"),
          "sales-discounts line",
        ).amount,
      ),
    ).toBe("-50.00");
    expect(
      moneyDecimal(
        must(
          gbpPnl.expenses.find((e) => e.account.id === "supplier-rebates"),
          "supplier-rebates line",
        ).amount,
      ),
    ).toBe("-40.00");
    expect(moneyDecimal(gbpPnl.totalIncome)).toBe("950.00");
    expect(moneyDecimal(gbpPnl.totalExpenses)).toBe("460.00");
    expect(moneyDecimal(gbpPnl.netIncome)).toBe("490.00");

    // Balance Sheet:
    // Assets: Bank (2000 - 1000 + 480 + 950 - 300 + 40 - 300 = 1870) + Equipment 1000 - AccumDepr 200 = 2670
    // Liabilities: Note 500 - Discount 20 = 480
    // Equity: Share Capital 2000 - Dividends 300 + Current Earnings 490 = 2190
    // 2670 === 480 + 2190
    const bs = balanceSheet(contraChart, entries, "2026-12-31");
    const gbpBs = must(bs.byCurrency[0], "GBP balance sheet");
    expect(gbpBs.balanced).toBe(true);
    expect(
      moneyDecimal(
        must(
          gbpBs.assets.find((a) => a.account.id === "accum-depr"),
          "accum-depr bs line",
        ).amount,
      ),
    ).toBe("-200.00");
    expect(
      moneyDecimal(
        must(
          gbpBs.liabilities.find((l) => l.account.id === "note-discount"),
          "note-discount line",
        ).amount,
      ),
    ).toBe("-20.00");
    expect(
      moneyDecimal(
        must(
          gbpBs.equity.find((e) => e.account.id === "dividends"),
          "dividends line",
        ).amount,
      ),
    ).toBe("-300.00");
    expect(moneyDecimal(gbpBs.totalAssets)).toBe("2670.00");
    expect(moneyDecimal(gbpBs.totalLiabilities)).toBe("480.00");
    expect(moneyDecimal(gbpBs.currentEarnings)).toBe("490.00");
    expect(moneyDecimal(gbpBs.totalEquity)).toBe("2190.00");

    // Closing into contra-equity (dividends) is rejected with exact code
    expectLedgerErrorCode(
      () =>
        createClosingEntry(contraChart, entries, {
          id: "c-close-bad",
          date: "2026-12-31",
          retainedEarningsAccountId: "dividends",
        }),
      "invalid-retained-earnings-account",
    );

    // Year-end close zeroes sales, sales-discounts, software, supplier-rebates, depreciation and transfers +490 to Retained Earnings
    const closing = createClosingEntry(contraChart, entries, {
      id: "c-close",
      date: "2026-12-31",
      retainedEarningsAccountId: "retained-earnings",
    });
    if (!closing) throw new Error("Expected closing entry");

    const afterClose = [...entries, closing];
    const bsAfter = must(
      balanceSheet(contraChart, afterClose, "2026-12-31").byCurrency[0],
      "post-close GBP balance sheet",
    );
    expect(bsAfter.balanced).toBe(true);
    expect(moneyDecimal(bsAfter.currentEarnings)).toBe("0.00");
    expect(
      moneyDecimal(
        must(
          bsAfter.equity.find((e) => e.account.id === "retained-earnings"),
          "retained earnings line",
        ).amount,
      ),
    ).toBe("490.00");
    expect(
      createClosingEntry(contraChart, afterClose, {
        id: "c-close-2",
        date: "2026-12-31",
        retainedEarningsAccountId: "retained-earnings",
      }),
    ).toBeNull();

    // Reversing the closing entry preserves isClosing so P&L is not doubled and BS returns profit to currentEarnings
    const closingReversal = reverseJournalEntry(contraChart, closing, {
      id: "c-close-rev",
      date: "2026-12-31",
    });
    expect(closingReversal.isClosing).toBe(true);
    const afterReversal = [...afterClose, closingReversal];
    expect(
      moneyDecimal(
        must(
          incomeStatement(contraChart, afterReversal, { from: "2026-01-01", to: "2026-12-31" })
            .byCurrency[0],
          "post-reversal GBP P&L",
        ).netIncome,
      ),
    ).toBe("490.00");
    const bsReverted = must(
      balanceSheet(contraChart, afterReversal, "2026-12-31").byCurrency[0],
      "reverted GBP balance sheet",
    );
    expect(bsReverted.balanced).toBe(true);
    expect(moneyDecimal(bsReverted.currentEarnings)).toBe("490.00");
    expect(bsReverted.equity.find((e) => e.account.id === "retained-earnings")).toBeUndefined();
  });
});

describe("multi-year rollover, net-loss close, and net-zero close", () => {
  it("rolls losses and zero-profit years cleanly into retained earnings without contaminating subsequent years", () => {
    const year1Entries = [
      createJournalEntry(standardChart, {
        id: "y1-cap",
        date: "2025-01-01",
        description: "Initial capital",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("1000.00", "GBP") },
          { accountId: "share-capital", direction: "credit", amount: parseMoney("1000.00", "GBP") },
        ],
      }),
      createJournalEntry(standardChart, {
        id: "y1-sales",
        date: "2025-04-01",
        description: "Year 1 sales",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("500.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("500.00", "GBP") },
        ],
      }),
      createJournalEntry(standardChart, {
        id: "y1-exp",
        date: "2025-05-01",
        description: "Year 1 expenses",
        lines: [
          { accountId: "software", direction: "debit", amount: parseMoney("800.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("800.00", "GBP") },
        ],
      }),
    ];

    // Year 1 closes at a £300 net loss -> debits Retained Earnings
    const y1Close = createClosingEntry(standardChart, year1Entries, {
      id: "y1-close",
      date: "2025-12-31",
      retainedEarningsAccountId: "retained-earnings",
    });
    if (!y1Close) throw new Error("Expected Year 1 close");
    expect(y1Close.lines.find((l) => l.accountId === "retained-earnings")).toMatchObject({
      direction: "debit",
      amount: parseMoney("300.00", "GBP"),
    });

    // Year 2 breaks even (£1,000 sales, £1,000 expenses -> £0 net)
    const year2Entries = [
      ...year1Entries,
      y1Close,
      createJournalEntry(standardChart, {
        id: "y2-sales",
        date: "2026-02-01",
        description: "Year 2 sales",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("1000.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("1000.00", "GBP") },
        ],
      }),
      createJournalEntry(standardChart, {
        id: "y2-exp",
        date: "2026-03-01",
        description: "Year 2 expenses",
        lines: [
          { accountId: "software", direction: "debit", amount: parseMoney("1000.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("1000.00", "GBP") },
        ],
      }),
    ];

    const y2Close = createClosingEntry(standardChart, year2Entries, {
      id: "y2-close",
      date: "2026-12-31",
      retainedEarningsAccountId: "retained-earnings",
    });
    if (!y2Close) throw new Error("Expected Year 2 close");
    // Net profit is 0 so Retained Earnings receives no zero-amount line
    expect(y2Close.lines.find((l) => l.accountId === "retained-earnings")).toBeUndefined();

    // Year 3 earns £1,600 net profit (open)
    const allEntries = [
      ...year2Entries,
      y2Close,
      createJournalEntry(standardChart, {
        id: "y3-sales",
        date: "2027-02-01",
        description: "Year 3 sales",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("2000.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("2000.00", "GBP") },
        ],
      }),
      createJournalEntry(standardChart, {
        id: "y3-exp",
        date: "2027-03-01",
        description: "Year 3 expenses",
        lines: [
          { accountId: "software", direction: "debit", amount: parseMoney("400.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("400.00", "GBP") },
        ],
      }),
    ];

    const bsY3 = must(
      balanceSheet(standardChart, allEntries, "2027-12-31").byCurrency[0],
      "Year 3 GBP balance sheet",
    );
    expect(bsY3.balanced).toBe(true);
    expect(
      moneyDecimal(
        must(
          bsY3.equity.find((e) => e.account.id === "retained-earnings"),
          "Year 3 retained earnings",
        ).amount,
      ),
    ).toBe("-300.00");
    expect(moneyDecimal(bsY3.currentEarnings)).toBe("1600.00");
    expect(moneyDecimal(bsY3.totalEquity)).toBe("2300.00"); // 1000 - 300 + 1600
    expect(moneyDecimal(bsY3.totalAssets)).toBe("2300.00"); // 1000 + 500 - 800 + 1000 - 1000 + 2000 - 400
  });
});

describe("ledger ordering, boundary conditions, and integrity guards", () => {
  it("sorts out-of-order entries deterministically and preserves opening balance with zero movements in range", () => {
    const later = createJournalEntry(standardChart, {
      id: "ord-2",
      date: "2026-06-15",
      description: "Second deposit",
      lines: [
        { accountId: "bank-gbp", direction: "debit", amount: parseMoney("250.00", "GBP") },
        { accountId: "sales", direction: "credit", amount: parseMoney("250.00", "GBP") },
      ],
    });
    const earlier = createJournalEntry(standardChart, {
      id: "ord-1",
      date: "2026-01-10",
      description: "First deposit",
      lines: [
        { accountId: "bank-gbp", direction: "debit", amount: parseMoney("100.00", "GBP") },
        { accountId: "sales", direction: "credit", amount: parseMoney("100.00", "GBP") },
      ],
    });

    // Pass out-of-order: [later, earlier]
    const full = must(
      accountLedger(standardChart, [later, earlier], "bank-gbp").byCurrency[0],
      "full GBP bank ledger",
    );
    expect(full.movements.map((m) => m.entryId)).toEqual(["ord-1", "ord-2"]);
    expect(full.movements.map((m) => moneyDecimal(m.runningBalance))).toEqual(["100.00", "350.00"]);

    // Quiet window between Feb and May has zero movements but carries opening balance £100 forward
    const quiet = must(
      accountLedger(standardChart, [later, earlier], "bank-gbp", {
        from: "2026-02-01",
        to: "2026-05-31",
      }).byCurrency[0],
      "quiet GBP bank ledger",
    );
    expect(moneyDecimal(quiet.openingBalance)).toBe("100.00");
    expect(quiet.movements).toHaveLength(0);
    expect(moneyDecimal(quiet.closingBalance)).toBe("100.00");
  });

  it("rejects duplicate entry ids, invalid inputs, and malformed directions/balances with stable error codes", () => {
    expectLedgerErrorCode(
      () =>
        createChartOfAccounts([
          {
            id: "bad",
            code: "1000",
            name: "Bad",
            type: "asset",
            // @ts-expect-error testing runtime guard
            normalBalance: "sideways",
          },
        ]),
      "invalid-normal-balance",
    );

    expectLedgerErrorCode(
      () =>
        createJournalEntry(standardChart, {
          id: "one-line",
          date: "2026-01-01",
          description: "Too short",
          lines: [
            { accountId: "bank-gbp", direction: "debit", amount: parseMoney("10.00", "GBP") },
          ],
        }),
      "insufficient-lines",
    );

    expectLedgerErrorCode(
      () =>
        createJournalEntry(standardChart, {
          id: "zero-amt",
          date: "2026-01-01",
          description: "Zero",
          lines: [
            { accountId: "bank-gbp", direction: "debit", amount: parseMoney("0.00", "GBP") },
            { accountId: "sales", direction: "credit", amount: parseMoney("0.00", "GBP") },
          ],
        }),
      "non-positive-amount",
    );

    expectLedgerErrorCode(
      () =>
        createJournalEntry(standardChart, {
          id: "neg-amt",
          date: "2026-01-01",
          description: "Negative",
          lines: [
            { accountId: "bank-gbp", direction: "debit", amount: parseMoney("-10.00", "GBP") },
            { accountId: "sales", direction: "credit", amount: parseMoney("-10.00", "GBP") },
          ],
        }),
      "non-positive-amount",
    );

    expectLedgerErrorCode(
      () =>
        createJournalEntry(standardChart, {
          id: "bad-dir",
          date: "2026-01-01",
          description: "Invalid direction",
          lines: [
            {
              accountId: "bank-gbp",
              // @ts-expect-error testing runtime guard
              direction: "left",
              amount: parseMoney("10.00", "GBP"),
            },
            { accountId: "sales", direction: "credit", amount: parseMoney("10.00", "GBP") },
          ],
        }),
      "invalid-direction",
    );

    const valid = createJournalEntry(standardChart, {
      id: "dup-1",
      date: "2024-02-29", // valid leap-year calendar date
      description: "Valid leap-day entry",
      lines: [
        { accountId: "bank-gbp", direction: "debit", amount: parseMoney("10.00", "GBP") },
        { accountId: "sales", direction: "credit", amount: parseMoney("10.00", "GBP") },
      ],
    });
    expectLedgerErrorCode(
      () => trialBalance(standardChart, [valid, valid], "2026-12-31"),
      "duplicate-entry-id",
    );
    expectLedgerErrorCode(
      () => balanceSheet(standardChart, [valid, valid], "2026-12-31"),
      "duplicate-entry-id",
    );
    expectLedgerErrorCode(
      () =>
        incomeStatement(standardChart, [valid, valid], { from: "2024-01-01", to: "2026-12-31" }),
      "duplicate-entry-id",
    );
    expectLedgerErrorCode(
      () => accountLedger(standardChart, [valid, valid], "bank-gbp"),
      "duplicate-entry-id",
    );
    expectLedgerErrorCode(
      () => incomeStatement(standardChart, [valid], { from: "2026-12-31", to: "2026-01-01" }),
      "invalid-period",
    );

    // Empty-string date filters must throw invalid-date instead of silently being ignored
    expectLedgerErrorCode(
      () => accountLedger(standardChart, [valid], "bank-gbp", { from: "" }),
      "invalid-date",
    );
    expectLedgerErrorCode(
      () => accountLedger(standardChart, [valid], "bank-gbp", { to: "" }),
      "invalid-date",
    );
    expectLedgerErrorCode(
      () =>
        createClosingEntry(standardChart, [valid], {
          id: "c-empty-from",
          date: "2024-12-31",
          from: "",
          retainedEarningsAccountId: "retained-earnings",
        }),
      "invalid-date",
    );

    // Closing date must equal period end `to`, and cannot collide with an existing entry id
    expectLedgerErrorCode(
      () =>
        createClosingEntry(standardChart, [valid], {
          id: "c-backdated",
          date: "2024-06-30",
          to: "2024-12-31",
          retainedEarningsAccountId: "retained-earnings",
        }),
      "invalid-period",
    );
    expectLedgerErrorCode(
      () =>
        createClosingEntry(standardChart, [valid], {
          id: "c-forward-dated",
          date: "2025-01-01",
          to: "2024-12-31",
          retainedEarningsAccountId: "retained-earnings",
        }),
      "invalid-period",
    );
    expectLedgerErrorCode(
      () =>
        createClosingEntry(standardChart, [valid], {
          id: "dup-1",
          date: "2024-12-31",
          retainedEarningsAccountId: "retained-earnings",
        }),
      "duplicate-entry-id",
    );
  });

  it("handles 3-decimal KWD, values above MAX_SAFE_INTEGER, archived P&L close, and rejects archived retained earnings", () => {
    const activeChart = createChartOfAccounts([
      { id: "bank", code: "1000", name: "Bank", type: "asset" },
      { id: "re", code: "3100", name: "Retained Earnings", type: "equity" },
      { id: "old-sales", code: "4000", name: "Legacy Sales", type: "income" },
    ]);
    const bigEntry = createJournalEntry(activeChart, {
      id: "big-kwd",
      date: "2026-06-15",
      description: "High-precision KWD sale",
      lines: [
        {
          accountId: "bank",
          direction: "debit",
          amount: parseMoney("9007199254740993.125", "KWD"),
        },
        {
          accountId: "old-sales",
          direction: "credit",
          amount: parseMoney("9007199254740993.125", "KWD"),
        },
      ],
    });

    // Archiving the P&L account later still permits closing it into active Retained Earnings
    const archivedPnlChart = createChartOfAccounts([
      { id: "bank", code: "1000", name: "Bank", type: "asset" },
      { id: "re", code: "3100", name: "Retained Earnings", type: "equity" },
      { id: "old-sales", code: "4000", name: "Legacy Sales", type: "income", archived: true },
    ]);
    const close = createClosingEntry(archivedPnlChart, [bigEntry], {
      id: "close-kwd",
      date: "2026-12-31",
      from: "2026-01-01",
      to: "2026-12-31",
      retainedEarningsAccountId: "re",
    });
    if (!close) throw new Error("Expected closing entry for KWD");
    const bs = must(
      balanceSheet(archivedPnlChart, [bigEntry, close], "2026-12-31").byCurrency[0],
      "KWD balance sheet",
    );
    expect(bs.balanced).toBe(true);
    expect(moneyDecimal(bs.totalAssets)).toBe("9007199254740993.125");
    expect(moneyDecimal(bs.totalEquity)).toBe("9007199254740993.125");
    expect(moneyDecimal(bs.currentEarnings)).toBe("0.000");

    // Closing into an archived Retained Earnings account is rejected
    const archivedReChart = createChartOfAccounts([
      { id: "bank", code: "1000", name: "Bank", type: "asset" },
      { id: "re", code: "3100", name: "Retained Earnings", type: "equity", archived: true },
      { id: "old-sales", code: "4000", name: "Legacy Sales", type: "income" },
    ]);
    expectLedgerErrorCode(
      () =>
        createClosingEntry(archivedReChart, [bigEntry], {
          id: "close-archived-re",
          date: "2026-12-31",
          retainedEarningsAccountId: "re",
        }),
      "archived-account",
    );
  });
});
