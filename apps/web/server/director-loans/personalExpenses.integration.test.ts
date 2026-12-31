import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { reportPerformance } from "@ambial/core/reporting";
import { categoryStore } from "../categories/store";
import { personalExpenseStore } from "../personal-expenses/store";
import { money, repaymentTestFixture } from "./repaymentTestFixture";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Personally paid expense reporting and repayment", () => {
  const {
    database,
    loans,
    expenses,
    statements,
    user,
    other,
    outsider,
    company,
    partyId,
    payment,
    advance,
  } = repaymentTestFixture();
  const personal = personalExpenseStore(database);

  async function record(
    companyId: string,
    value = "2400",
    date = "2026-11-03",
    paidBy = user,
    currency: "GBP" | "EUR" = "GBP",
  ) {
    const category = (await categoryStore(database).loadCategories(paidBy, companyId)).items[0];
    if (!category) throw new Error("Synthetic expense category unavailable.");
    return personal.recordPersonalExpense(paidBy, companyId, {
      approvalId: randomUUID(),
      supplier: "Synthetic supplier",
      date,
      amount: { currency, minorUnits: value },
      category: category.id,
      categoryName: category.name,
      purpose: "Company hosting",
      receiptId: null,
    });
  }

  it("includes the expense once in the chosen period and records a liability without a bank movement", async () => {
    const companyId = await company();
    const entry = await record(companyId);
    expect(await statements.listWallets(user, companyId)).toEqual([]);
    const report = await expenses.loadExpenseReport(user, companyId, {
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(report.approved).toMatchObject([
      {
        personalExpenseId: entry.id,
        description: "Synthetic supplier",
        expenseDescription: "Company hosting",
        amount: money("2400"),
      },
    ]);
    expect(report.pendingCount).toBe(0);
    expect(reportPerformance([], report.approved, [])).toEqual([
      { currency: "GBP", income: money("0"), expenses: money("2400"), profit: money("-2400") },
    ]);
    expect(
      await expenses.loadExpenseReport(user, companyId, { from: "2026-12-01", to: "2026-12-31" }),
    ).toEqual({ approved: [], pendingCount: 0 });
    expect(await loans.listDirectorLoanTotals(user, companyId, "2026-11-02")).toEqual([]);
    expect(await loans.listDirectorLoanTotals(user, companyId, "2026-11-30")).toEqual([
      { lent: money("0"), paidPersonally: money("2400"), repaid: money("0"), owed: money("2400") },
    ]);
    await expect(
      expenses.loadExpenseReport(outsider, companyId, { from: "2026-11-01", to: "2026-11-30" }),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("repays personally paid expenses together with advances and keeps them as one recorded expense", async () => {
    const companyId = await company();
    const userPartyId = await partyId(companyId);
    await advance(companyId, "100.00");
    await record(companyId);
    const repayment = await payment(companyId, "-124.00");
    const repPreview = await loans.previewDirectorLoanRepayment(user, companyId, repayment);
    expect(repPreview).toMatchObject({
      before: money("12400"),
      repayment: money("12400"),
      after: money("0"),
      eligible: true,
      partyId: userPartyId,
    });
    await loans.recordDirectorLoanRepayment(user, companyId, {
      ...repayment,
      expectedBefore: repPreview.before,
      partyId: repPreview.partyId,
      previewToken: repPreview.previewToken,
    });
    expect(await loans.listDirectorLoanTotals(user, companyId, "2026-11-30")).toEqual([
      {
        lent: money("10000"),
        paidPersonally: money("2400"),
        repaid: money("12400"),
        owed: money("0"),
      },
    ]);
    const detail = await loans.loadDirectorLoanReport(user, companyId, "2026-11-30");
    expect(detail.entries.map((e) => [e.kind, e.amount.minorUnits]).sort()).toEqual([
      ["advance", "10000"],
      ["personal-expense", "2400"],
      ["repayment", "-12400"],
    ]);
    await expect(
      loans.loadDirectorLoanReport(outsider, companyId, "2026-11-30"),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(
      (await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }))
        .approved,
    ).toHaveLength(1);
  });

  it("keeps personal funding separate by lender, company, currency and payment date", async () => {
    const companyId = await company();
    await record(companyId, "90000", "2026-11-01", other);
    await record(companyId, "90000", "2026-11-01", user, "EUR");
    await record(await company(), "90000");
    await record(companyId, "90000", "2026-11-20");
    const repayment = await payment(companyId);
    expect(await loans.previewDirectorLoanRepayment(user, companyId, repayment)).toMatchObject({
      before: money("0"),
      eligible: false,
    });
    await record(companyId, "3000", "2026-11-05");
    expect(await loans.previewDirectorLoanRepayment(user, companyId, repayment)).toMatchObject({
      before: money("3000"),
      eligible: true,
    });
    const totals = await loans.listDirectorLoanTotals(user, companyId, "2026-11-10");
    expect(totals).toEqual([
      {
        lent: { currency: "EUR", minorUnits: "0" },
        paidPersonally: { currency: "EUR", minorUnits: "90000" },
        repaid: { currency: "EUR", minorUnits: "0" },
        owed: { currency: "EUR", minorUnits: "90000" },
      },
      {
        lent: money("0"),
        paidPersonally: money("93000"),
        repaid: money("0"),
        owed: money("93000"),
      },
    ]);
  });

  it("rejects a backdated repayment that would spend a later personal reimbursement twice", async () => {
    const companyId = await company();
    await record(companyId, "10000", "2026-11-01");
    const earlier = await payment(companyId, "-30.00", "2026-11-10");
    const later = await payment(companyId, "-80.00", "2026-11-20");
    const laterPreview = await loans.previewDirectorLoanRepayment(user, companyId, later);
    await loans.recordDirectorLoanRepayment(user, companyId, {
      ...later,
      expectedBefore: laterPreview.before,
      partyId: laterPreview.partyId,
      previewToken: laterPreview.previewToken,
    });
    await record(companyId, "10000", "2026-11-25");
    const earlierPreview = await loans.previewDirectorLoanRepayment(user, companyId, earlier);
    expect(earlierPreview).toMatchObject({
      before: money("10000"),
      eligible: false,
    });
    await expect(
      loans.recordDirectorLoanRepayment(user, companyId, {
        ...earlier,
        expectedBefore: earlierPreview.before,
        partyId: earlierPreview.partyId,
        previewToken: earlierPreview.previewToken,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});
