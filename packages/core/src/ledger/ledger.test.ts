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
