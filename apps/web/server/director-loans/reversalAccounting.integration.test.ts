import { randomUUID } from "node:crypto";
import type { Currency } from "@ambial/core/money";
import { reportPerformance } from "@ambial/core/reporting";
import { describe, expect, it, vi } from "vitest";
import { categoryStore } from "../categories/store";
import { personalExpenseStore } from "../personal-expenses/store";
import { money, repaymentTestFixture } from "./repaymentTestFixture";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Reversed personal expense accounting", () => {
  const { database, loans, expenses, statements, user, other, company, partyId, payment } =
    repaymentTestFixture();
  const personal = personalExpenseStore(database);
  const period = { from: "2026-11-01", to: "2026-11-30" };

  async function record(
    companyId: string,
    date = "2026-11-03",
    paidBy = user,
    currency: Currency = "GBP",
    value = "2400",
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

  async function reverse(companyId: string, expenseId: string) {
    await database.query(
      "INSERT INTO personal_expense_reversal(company_id,expense_id,reason,reversed_by) VALUES($1,$2,'Duplicate entry',$3)",
      [companyId, expenseId, user],
    );
  }

  it.each(["24.00", "48.00"])(
    "corrects the original expense period and preserves the %s bank repayment",
    async (repaid) => {
      const companyId = await company();
      const first = await record(companyId);
      const second = await record(companyId, "2026-11-04");
      const repayment = await payment(companyId, `-${repaid}`);
      const repPreview = await loans.previewDirectorLoanRepayment(user, companyId, repayment);
      await loans.recordDirectorLoanRepayment(user, companyId, {
        ...repayment,
        expectedBefore: repPreview.before,
        partyId: repPreview.partyId,
        previewToken: repPreview.previewToken,
      });
      const bankBefore = await statements.listTransactions(user, companyId);
      const repaymentsBefore = (
        await database.query("SELECT * FROM director_loan_repayment WHERE company_id=$1", [
          companyId,
        ])
      ).rows;
      await reverse(companyId, first.id);

      const report = await expenses.loadExpenseReport(user, companyId, period);
      expect(report.approved).toMatchObject([{ personalExpenseId: second.id }]);
      expect(report.pendingCount).toBe(0);
      expect(reportPerformance([], report.approved, [])).toEqual([
        { currency: "GBP", income: money("0"), expenses: money("2400"), profit: money("-2400") },
      ]);
      expect(
        await expenses.loadExpenseReport(user, companyId, { from: "2026-12-01", to: "2026-12-31" }),
      ).toEqual({ approved: [], pendingCount: 0 });
      expect(await loans.listDirectorLoanTotals(user, companyId, "2026-11-03")).toEqual([]);
      expect(await loans.listDirectorLoanTotals(user, companyId, period.to)).toEqual([
        {
          lent: money("0"),
          paidPersonally: money("2400"),
          repaid: money(repaid === "24.00" ? "2400" : "4800"),
          owed: money("0"),
          ...(repaid === "48.00" ? { overpaid: money("2400") } : {}),
        },
      ]);
      expect(await statements.listTransactions(user, companyId)).toEqual(bankBefore);
      expect(
        (
          await database.query("SELECT * FROM director_loan_repayment WHERE company_id=$1", [
            companyId,
          ])
        ).rows,
      ).toEqual(repaymentsBefore);
      expect(
        (await database.query("SELECT id FROM personal_expense WHERE company_id=$1", [companyId]))
          .rowCount,
      ).toBe(2);
    },
  );

  it("refuses repayments against reversed credit and permits repayments after a negative balance recovers", async () => {
    const companyId = await company();
    const userPartyId = await partyId(companyId);
    const reversed = await record(companyId);
    await record(companyId);
    const repaid = await payment(companyId, "-48.00");
    const repaidPreview = await loans.previewDirectorLoanRepayment(user, companyId, repaid);
    await loans.recordDirectorLoanRepayment(user, companyId, {
      ...repaid,
      expectedBefore: repaidPreview.before,
      partyId: repaidPreview.partyId,
      previewToken: repaidPreview.previewToken,
    });
    await reverse(companyId, reversed.id);
    const earlier = await payment(companyId, "-1.00", "2026-11-05");
    expect(await loans.previewDirectorLoanRepayment(user, companyId, earlier)).toMatchObject({
      before: money("2400"),
      eligible: false,
    });
    const negative = await payment(companyId, "-1.00", "2026-11-15");
    const negPreview = await loans.previewDirectorLoanRepayment(user, companyId, negative);
    expect(negPreview).toMatchObject({
      before: money("-2400"),
      eligible: false,
    });
    await expect(
      loans.recordDirectorLoanRepayment(user, companyId, {
        ...negative,
        expectedBefore: negPreview.before,
        partyId: negPreview.partyId,
        previewToken: negPreview.previewToken,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await record(companyId, "2026-11-20", user, "GBP", "4800");
    const recovered = await payment(companyId, "-24.00", "2026-11-21");
    const recPreview = await loans.previewDirectorLoanRepayment(user, companyId, recovered);
    expect(recPreview).toMatchObject({
      before: money("2400"),
      repayment: money("2400"),
      after: money("0"),
      eligible: true,
      partyId: userPartyId,
    });
    await loans.recordDirectorLoanRepayment(user, companyId, {
      ...recovered,
      expectedBefore: recPreview.before,
      partyId: recPreview.partyId,
      previewToken: recPreview.previewToken,
    });
    expect(await loans.listDirectorLoanTotals(user, companyId, period.to)).toEqual([
      { lent: money("0"), paidPersonally: money("7200"), repaid: money("7200"), owed: money("0") },
    ]);
  });

  it("keeps each payer's overpayment separate from other payers' credit in each currency and company", async () => {
    const companyId = await company();
    for (const currency of ["GBP", "EUR"] as const) {
      const reversed = await record(companyId, "2026-11-03", user, currency);
      await record(companyId, "2026-11-03", user, currency);
      const repayment = await payment(companyId, "-48.00", "2026-11-10", currency);
      const repPreview = await loans.previewDirectorLoanRepayment(user, companyId, repayment);
      await loans.recordDirectorLoanRepayment(user, companyId, {
        ...repayment,
        expectedBefore: repPreview.before,
        partyId: repPreview.partyId,
        previewToken: repPreview.previewToken,
      });
      await reverse(companyId, reversed.id);
      await record(companyId, "2026-11-03", other, currency, currency === "GBP" ? "2400" : "4800");
      const candidate = await payment(companyId, "-1.00", "2026-11-11", currency);
      expect(await loans.previewDirectorLoanRepayment(user, companyId, candidate)).toMatchObject({
        before: { currency, minorUnits: "-2400" },
        eligible: false,
      });
      expect(await loans.previewDirectorLoanRepayment(other, companyId, candidate)).toMatchObject({
        before: { currency, minorUnits: currency === "GBP" ? "2400" : "4800" },
        eligible: true,
      });
    }
    await record(await company(), "2026-11-03", user, "GBP", "90000");
    expect(await loans.listDirectorLoanTotals(user, companyId, period.to)).toEqual(
      (["EUR", "GBP"] as const).map((currency) => ({
        lent: { currency, minorUnits: "0" },
        paidPersonally: { currency, minorUnits: currency === "GBP" ? "4800" : "7200" },
        repaid: { currency, minorUnits: "4800" },
        owed: { currency, minorUnits: currency === "GBP" ? "2400" : "4800" },
        overpaid: { currency, minorUnits: "2400" },
      })),
    );
  });
});
