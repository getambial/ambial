import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ReportPeriod } from "../../lib/reports";
import { balanceSheetTestFixture } from "../balance-sheet/testFixture";
import { money } from "../director-loans/repaymentTestFixture";
import { reportingStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Independent company reporting queries", () => {
  const {
    database,
    user,
    other,
    outsider,
    company,
    loans,
    expenses,
    payments,
    personal,
    movements,
    personalExpense,
    invoice,
    expenseInput,
    payment,
    statements,
  } = balanceSheetTestFixture();
  const reports = reportingStore(database, async () => []);
  const period = { from: "2026-10-15", to: "2026-12-02" };
  const overview = (companyId: string, range: ReportPeriod = period) =>
    reports.loadReportOverview(user, companyId, range);
  const profitAndLoss = (companyId: string, range: ReportPeriod = period) =>
    reports.loadProfitAndLoss(user, companyId, range);

  it("moves bank spending between categories in its original period and retains the correction on each payment", async () => {
    const companyId = await company();
    const payments = [
      await payment(companyId, "-8.50", period.from),
      await payment(companyId, "-12.30", period.to),
    ];
    await expenses.recordExpenses(user, companyId, {
      approvalId: "initial-expenses",
      category: "subscriptions",
      categoryName: "Subscriptions",
      transactions: payments,
    });
    const before = await profitAndLoss(companyId);
    await expenses.changeExpenseCategories(other, companyId, {
      approvalId: "move-ad-spend",
      category: "marketing",
      categoryName: "Marketing & advertising",
      transactions: payments.map((payment) => ({
        ...payment,
        category: "subscriptions",
        categoryName: "Subscriptions",
        categoryRevision: 0,
        approvalGeneration: 1,
      })),
    });
    const after = await profitAndLoss(companyId);
    expect(before.spending).toMatchObject([{ categoryId: "subscriptions", amount: money("2080") }]);
    expect(after.spending).toMatchObject([{ categoryId: "marketing", amount: money("2080") }]);
    expect(after.performance).toEqual(before.performance);
    expect(after.valuation).toEqual(before.valuation);
    expect(after.pendingReviewCount).toBe(0);
    expect((await overview(companyId)).spending).toEqual(after.spending);
    const rows = await statements.listTransactions(user, companyId);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        expenseCategory: "marketing",
        expenseCategoryRevision: 1,
        expenseCategoryHistory: [
          {
            revision: 1,
            fromCategoryName: "Subscriptions",
            toCategoryName: "Marketing & advertising",
            changedByName: "Synthetic lender",
            changedAt: expect.any(String),
          },
        ],
      });
    }
  });

  it("groups exact partial-month income and approved spending without counting loans or invoice payments as income", async () => {
    const companyId = await company();
    const before = await invoice(companyId, "2026-10-14", "900.00");
    const first = await invoice(companyId, "2026-10-15", "100.01");
    const second = await invoice(companyId, "2026-11-15", "200.02");
    const third = await invoice(companyId, "2026-12-02", "300.00", "EUR");
    await invoice(companyId, "2026-12-03", "999.00");
    await invoice(await company(), "2026-11-01", "888.00", "USD");
    const [advance] = await movements(companyId, [
      { date: "2026-10-01", amount: "100.00", balance: "100.00" },
    ]);
    const [expense] = await movements(companyId, [
      { date: "2026-10-15", amount: "-10.00", balance: "90.00", type: "CARD_PAYMENT" },
    ]);
    if (!advance || !expense) throw new Error("Synthetic movements unavailable.");
    await loans.recordDirectorLoan(user, companyId, {
      transactionId: advance.id,
      evidenceHash: advance.evidenceHash,
      approvalId: randomUUID(),
    });
    await expenses.recordExpense(
      user,
      companyId,
      await expenseInput(companyId, {
        transactionId: expense.id,
        evidenceHash: expense.evidenceHash,
        expectedBefore: money("0"),
      }),
    );
    await personalExpense(companyId, user, "2026-10-15", "1");
    const active = await personalExpense(companyId, user, "2026-11-20", "2000");
    const reversed = await personalExpense(companyId, user, "2026-11-20", "9900");
    await personal.reversePersonalExpense(user, companyId, {
      expenseId: reversed.id,
      amount: reversed.amount,
      reason: "Duplicate entry",
    });
    await movements(companyId, [{ date: "2026-11-21", amount: "5.00", balance: "95.00" }]);
    const [receipt] = await movements(companyId, [
      { date: "2026-12-01", amount: "100.01", balance: "195.01" },
    ]);
    if (!receipt) throw new Error("Synthetic receipt unavailable.");
    await payments.matchPayment(user, companyId, {
      approvalId: randomUUID(),
      invoiceId: first.id,
      invoiceVersion: first.version,
      transactionId: receipt.id,
      evidenceHash: receipt.evidenceHash,
    });
    const result = await overview(companyId);
    expect(result.performance).toEqual([
      {
        currency: "EUR",
        income: { currency: "EUR", minorUnits: "30000" },
        expenses: { currency: "EUR", minorUnits: "0" },
        profit: { currency: "EUR", minorUnits: "30000" },
      },
      { currency: "GBP", income: money("30003"), expenses: money("3001"), profit: money("27002") },
    ]);
    expect(result.pendingReviewCount).toBe(1);
    expect(result.monthly.filter((row) => row.currency === "GBP")).toEqual([
      { month: "2026-10", currency: "GBP", income: money("10001"), expenses: money("1001") },
      { month: "2026-11", currency: "GBP", income: money("20002"), expenses: money("2000") },
      { month: "2026-12", currency: "GBP", income: money("0"), expenses: money("0") },
    ]);
    const pnl = await profitAndLoss(companyId);
    expect(pnl.performance).toEqual(result.performance);
    expect(pnl.spending).toEqual(result.spending);
    expect(pnl.pendingReviewCount).toBe(1);
    expect(pnl.issuedInvoices.map((row) => row.id)).toEqual([third.id, second.id, first.id]);
    expect(pnl.issuedInvoices.some((row) => row.id === before.id)).toBe(false);
    expect(pnl.approvedTransactions.map((row) => row.transactionId)).toEqual(
      expect.arrayContaining([expense.id, active.id]),
    );
    expect(pnl.approvedTransactions.some((row) => row.transactionId === reversed.id)).toBe(false);
    expect(
      result.spending.every((row) =>
        pnl.approvedTransactions.some((source) => source.category === row.categoryId),
      ),
    ).toBe(true);
    expect(result.wallets[0]?.points).toEqual([
      { date: "2026-10-31", balance: money("9000"), observedDate: "2026-10-15" },
      { date: "2026-11-30", balance: money("9500"), observedDate: "2026-11-21" },
      { date: "2026-12-02", balance: money("19501"), observedDate: "2026-12-01" },
    ]);
  });

  it("values only this company’s recorded entries at their dates and retains evidence for foreign rows", async () => {
    const companyId = await company();
    const sale = await invoice(companyId, "2026-11-02", "100.00", "EUR");
    await invoice(companyId, "2026-10-14", "18.00", "EUR");
    await invoice(await company(), "2026-11-02", "25.00", "EUR");
    await invoice(companyId, "2026-11-03", "10.00", "GBP");
    const expense = await personalExpense(companyId, user, "2026-11-01", "1000", "EUR");
    const readRates = vi.fn(async () => [
      {
        date: "2026-10-30",
        from: "EUR" as const,
        to: "GBP" as const,
        rate: "0.8500",
        source: "https://example.test/eur",
      },
      {
        date: "2026-11-02",
        from: "EUR" as const,
        to: "GBP" as const,
        rate: "0.8600",
        source: "https://example.test/eur",
      },
    ]);
    const store = reportingStore(database, readRates);
    await expect(store.loadProfitAndLoss(outsider, companyId, period)).rejects.toMatchObject({
      code: "not-found",
    });
    expect(readRates).not.toHaveBeenCalled();
    const { valuation } = await store.loadProfitAndLoss(user, companyId, period);
    expect(readRates).toHaveBeenCalledWith(database, "2026-10-25", "2026-11-02");
    expect(valuation).toMatchObject({
      income: money("9600"),
      expenses: money("850"),
      profit: money("8750"),
      missingCount: 0,
    });
    expect(valuation?.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: expense.id,
          kind: "personal-expense",
          converted: money("850"),
          rate: expect.objectContaining({ date: "2026-10-30" }),
        }),
        expect.objectContaining({
          id: sale.id,
          kind: "invoice",
          converted: money("8600"),
          rate: expect.objectContaining({ date: "2026-11-02" }),
        }),
      ]),
    );
    expect((await profitAndLoss(companyId)).valuation).toMatchObject({
      income: null,
      expenses: null,
      profit: null,
      missingCount: 2,
    });
  });
  it("separates the reporting currency from company type and skips FX for domestic books", async () => {
    const unknown = await company(false);
    await invoice(unknown, "2026-11-01", "20.00", "EUR");
    const rates = vi.fn(async () => []);
    const store = reportingStore(database, rates);
    expect((await store.loadProfitAndLoss(user, unknown, period)).valuation).toMatchObject({
      currency: "GBP",
      income: null,
      missingCount: 1,
    });
    expect(rates).toHaveBeenCalledOnce();
    rates.mockClear();
    const domestic = await company();
    await invoice(domestic, "2026-11-01", "20.00", "GBP");
    expect((await store.loadProfitAndLoss(user, domestic, period)).valuation?.profit).toEqual(
      money("2000"),
    );
    expect(rates).not.toHaveBeenCalled();
  });

  it("preserves category identity and unlike currencies, including amounts beyond Number precision", async () => {
    const companyId = await company();
    await personalExpense(companyId, user, "2026-11-01", "900719925474099301");
    await personalExpense(companyId, user, "2026-11-02", "1");
    await personalExpense(companyId, other, "2026-11-01", "123", "EUR");
    await invoice(companyId, "2026-11-01", "9007199254740993.03");
    const result = await overview(companyId);
    const pnl = await profitAndLoss(companyId);
    expect(result.performance.find((row) => row.currency === "GBP")).toEqual({
      currency: "GBP",
      income: money("900719925474099303"),
      expenses: money("900719925474099302"),
      profit: money("1"),
    });
    expect(result.spending).toHaveLength(2);
    expect(result.spending.map((row) => row.amount)).toEqual(
      expect.arrayContaining([money("900719925474099302"), { currency: "EUR", minorUnits: "123" }]),
    );
    expect(pnl.spending).toEqual(result.spending);
  });

  it("returns daily observations and explicit missing days for a one-month period", async () => {
    const companyId = await company();
    await movements(companyId, [{ date: "2026-11-03", amount: "10.00", balance: "10.00" }]);
    await movements(companyId, [
      { date: "2026-11-05", amount: "-2.00", balance: "8.00", type: "CARD_PAYMENT" },
    ]);
    const result = await overview(companyId, { from: "2026-11-02", to: "2026-11-06" });
    expect(result.wallets).toEqual([
      {
        walletId: expect.any(String),
        account: "wallet",
        currency: "GBP",
        points: [
          { date: "2026-11-02", balance: null, observedDate: null },
          { date: "2026-11-03", balance: money("1000"), observedDate: "2026-11-03" },
          { date: "2026-11-04", balance: null, observedDate: null },
          { date: "2026-11-05", balance: money("800"), observedDate: "2026-11-05" },
          { date: "2026-11-06", balance: null, observedDate: null },
        ],
      },
    ]);
    expect(result.pendingReviewCount).toBe(2);
  });

  it("nulls ambiguous days and discontinuous balances, including continuity across the period boundary", async () => {
    const companyId = await company();
    await movements(companyId, [{ date: "2026-10-31", amount: "10.00", balance: "10.00" }]);
    await movements(companyId, [
      { date: "2026-11-01", amount: "-2.00", balance: "7.00", type: "CARD_PAYMENT" },
    ]);
    await movements(companyId, [{ date: "2026-11-02", amount: "1.00", balance: "8.00" }]);
    await movements(companyId, [{ date: "2026-11-02", amount: "1.00", balance: "9.00" }]);
    const result = await overview(companyId, { from: "2026-11-01", to: "2026-11-02" });
    expect(result.wallets[0]?.points.every((point) => point.balance === null)).toBe(true);
  });

  it("uses reverse row order within a file and keeps wallets and currencies separate", async () => {
    const companyId = await company();
    await movements(companyId, [
      { date: "2026-11-01", amount: "-2.00", balance: "8.00", type: "CARD_PAYMENT" },
      { date: "2026-11-01", amount: "10.00", balance: "10.00" },
    ]);
    await movements(companyId, [
      {
        date: "2026-11-01",
        amount: "-5.00",
        balance: "-5.00",
        account: "second",
        currency: "EUR",
        type: "FEE",
      },
    ]);
    const result = await overview(companyId, { from: "2026-11-01", to: "2026-11-01" });
    expect(result.wallets).toEqual([
      {
        walletId: expect.any(String),
        account: "second",
        currency: "EUR",
        points: [
          {
            date: "2026-11-01",
            balance: { currency: "EUR", minorUnits: "-500" },
            observedDate: "2026-11-01",
          },
        ],
      },
      {
        walletId: expect.any(String),
        account: "wallet",
        currency: "GBP",
        points: [{ date: "2026-11-01", balance: money("800"), observedDate: "2026-11-01" }],
      },
    ]);
  });

  it("fills missing months but bounds generation to applicable evidence for huge selections", async () => {
    const companyId = await company();
    await movements(companyId, [{ date: "2026-09-01", amount: "10.00", balance: "10.00" }]);
    await movements(companyId, [{ date: "2026-11-01", amount: "2.00", balance: "12.00" }]);
    const result = await overview(companyId, { from: "0001-01-01", to: "9999-12-31" });
    expect(result.monthly.map((row) => row.month)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(result.wallets[0]?.points).toEqual([
      { date: "2026-09-30", balance: money("1000"), observedDate: "2026-09-01" },
      { date: "2026-10-31", balance: null, observedDate: null },
      { date: "2026-11-30", balance: money("1200"), observedDate: "2026-11-01" },
    ]);
  });

  it("scopes both loaders to membership and rejects invalid dates without leaking data", async () => {
    const companyId = await company();
    await invoice(companyId);
    for (const load of [reports.loadReportOverview, reports.loadProfitAndLoss]) {
      await expect(load(outsider, companyId, period)).rejects.toMatchObject({ code: "not-found" });
      await expect(
        load(user, companyId, { from: "2026-02-30", to: "2026-03-01" }),
      ).rejects.toMatchObject({ code: "validation" });
      await expect(
        load(user, companyId, { from: period.to, to: period.from }),
      ).rejects.toMatchObject({ code: "validation" });
    }
    const empty = await company();
    expect(await overview(empty)).toEqual({
      period,
      performance: [],
      pendingReviewCount: 0,
      monthly: [],
      spending: [],
      wallets: [],
    });
    expect(await profitAndLoss(empty)).toEqual({
      valuation: {
        currency: "GBP",
        entries: [],
        income: money("0"),
        expenses: money("0"),
        profit: money("0"),
        missingCount: 0,
      },
      performance: [],
      approvedTransactions: [],
      issuedInvoices: [],
      spending: [],
      pendingReviewCount: 0,
    });
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      companyId,
      user,
    ]);
    await expect(overview(companyId)).rejects.toMatchObject({ code: "not-found" });
  });
});
