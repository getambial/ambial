import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { money, repaymentTestFixture } from "./repaymentTestFixture";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Director loan repayment expense exclusion", () => {
  const { database, loans, statements, expenses, user, company, advance, payment, expenseInput } =
    repaymentTestFixture();
  async function setup(type: string) {
    const companyId = await company();
    await advance(companyId);
    const transaction = await payment(companyId, "-30.00", "2026-11-10", "GBP", type);
    const preview = await loans.previewDirectorLoanRepayment(user, companyId, transaction);
    return {
      companyId,
      input: {
        ...transaction,
        expectedBefore: preview.before,
        partyId: preview.partyId,
        previewToken: preview.previewToken,
      },
    };
  }

  it("keeps an incoming deposit in the period warning after the last expense is approved", async () => {
    const companyId = await company();
    const deposit = await payment(companyId, "50.00", "2026-11-02", "GBP", "TOPUP");
    await payment(companyId, "100.00", "2026-12-01", "GBP", "TOPUP");
    const outgoing = await payment(companyId);
    const report = () =>
      expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" });
    expect((await report()).pendingCount).toBe(2);
    await expenses.recordExpense(
      user,
      companyId,
      await expenseInput(companyId, { ...outgoing, expectedBefore: money("0") }),
    );
    const reviewed = await report();
    expect(reviewed.pendingCount).toBe(1);
    await loans.recordDirectorLoan(user, companyId, { ...deposit, approvalId: randomUUID() });
    expect(await report()).toEqual({ ...reviewed, pendingCount: 0 });
  });

  it.each(["CARD_PAYMENT", "TRANSFER"])(
    "excludes a repaid %s from single and batch expenses and pending expense reports",
    async (type) => {
      const { companyId, input } = await setup(type);
      const details = await expenseInput(companyId, input);
      expect(
        (
          await expenses.loadExpenseReport(user, companyId, {
            from: "2026-11-01",
            to: "2026-11-30",
          })
        ).pendingCount,
      ).toBe(1);
      await loans.recordDirectorLoanRepayment(user, companyId, input);
      await expect(expenses.recordExpense(user, companyId, details)).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(
        expenses.recordExpenses(user, companyId, {
          ...details,
          approvalId: randomUUID(),
          transactions: [input],
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(
        await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }),
      ).toEqual({ approved: [], pendingCount: 0 });
      expect(
        (await statements.listTransactions(user, companyId)).find(
          (row) => row.id === input.transactionId,
        ),
      ).toMatchObject({ directorLoanRepayment: true, reviewable: false, expenseAmount: null });
      const another = await setup(type);
      await expenses.recordExpense(
        user,
        another.companyId,
        await expenseInput(another.companyId, another.input),
      );
      await expect(
        loans.recordDirectorLoanRepayment(user, another.companyId, another.input),
      ).rejects.toMatchObject({ code: "conflict" });
    },
  );

  it.each(["CARD_PAYMENT", "TRANSFER"])(
    "serializes a repayment against an expense approval on the same %s",
    async (type) => {
      const { companyId, input } = await setup(type);
      const details = await expenseInput(companyId, input);
      const results = await Promise.allSettled([
        loans.recordDirectorLoanRepayment(user, companyId, input),
        expenses.recordExpense(user, companyId, details),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { code: "conflict" },
      });
      const counts = await database.query<{ count: string }>(
        "SELECT count(*)::text FROM (SELECT transaction_id FROM director_loan_repayment WHERE company_id=$1 UNION ALL SELECT transaction_id FROM statement_expense WHERE company_id=$1) treatments",
        [companyId],
      );
      expect(counts.rows[0]?.count).toBe("1");
    },
  );
});
