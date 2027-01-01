import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { reportingStore } from "../reporting/store";
import { bankTreatmentStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const headers = [
  "Date completed (UTC)",
  "ID",
  "Type",
  "State",
  "Description",
  "Reference",
  "Account",
  "Payment currency",
  "Total amount",
  "Amount",
  "Orig currency",
  "Orig amount",
  "Fee",
  "Fee currency",
  "Balance",
  "Exchange rate",
];

function csv(rows: string[][]) {
  return [headers, ...rows]
    .map((row) => row.map((v) => `"${v.replaceAll('"', '""')}"`).join(","))
    .join("\r\n");
}

describe.skipIf(!databaseUrl)("UK bank transaction treatments and reversals", () => {
  const schema = `treatment_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const treatments = bankTreatmentStore(database);
  const reporting = reportingStore(database, async () => []);
  const balanceSheets = balanceSheetStore(database, async () => []);
  const userId = randomUUID();
  const outsiderId = randomUUID();
  let companyId: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1,$2,$3,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),($4,$5,$6,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
      [
        userId,
        "Alex Founder",
        "alex@example.test",
        outsiderId,
        "Other User",
        "outsider@example.test",
      ],
    );
    companyId = (
      await companies.createCompany(userId, "North Street Studio Ltd", {
        countryCode: "GB",
        businessType: "uk-ltd",
      })
    ).id;
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("handles refunds, other income, dividends, tax payments and reversals across P&L and Balance Sheet", async () => {
    // Running balance starts at 0.00:
    // 1) +500.00 TOPUP (other-income: bank interest/grant) -> 500.00
    // 2) -100.00 CARD_PAYMENT (expense: subscriptions) -> 400.00
    // 3) +25.00 CARD_REFUND (expense-refund: subscriptions) -> 425.00
    // 4) -150.00 TRANSFER (dividend) -> 275.00
    // 5) -50.00 TRANSFER (tax-payment: HMRC) -> 225.00
    const statement = csv([
      [
        "2026-11-10",
        "tx-tax",
        "TRANSFER",
        "COMPLETED",
        "HMRC Corp Tax",
        "",
        "Main",
        "GBP",
        "-50.00",
        "-50.00",
        "GBP",
        "-50.00",
        "0.00",
        "GBP",
        "225.00",
        "",
      ],
      [
        "2026-11-08",
        "tx-div",
        "TRANSFER",
        "COMPLETED",
        "Interim Dividend",
        "",
        "Main",
        "GBP",
        "-150.00",
        "-150.00",
        "GBP",
        "-150.00",
        "0.00",
        "GBP",
        "275.00",
        "",
      ],
      [
        "2026-11-06",
        "tx-ref",
        "CARD_REFUND",
        "COMPLETED",
        "Cloud Refund",
        "",
        "Main",
        "GBP",
        "25.00",
        "25.00",
        "GBP",
        "25.00",
        "0.00",
        "GBP",
        "425.00",
        "",
      ],
      [
        "2026-11-04",
        "tx-exp",
        "CARD_PAYMENT",
        "COMPLETED",
        "Cloud Hosting",
        "",
        "Main",
        "GBP",
        "-100.00",
        "-100.00",
        "GBP",
        "-100.00",
        "0.00",
        "GBP",
        "400.00",
        "",
      ],
      [
        "2026-11-02",
        "tx-inc",
        "TOPUP",
        "COMPLETED",
        "Bank Interest",
        "",
        "Main",
        "GBP",
        "500.00",
        "500.00",
        "GBP",
        "500.00",
        "0.00",
        "GBP",
        "500.00",
        "",
      ],
    ]);
    const preview = await statements.preview(userId, companyId, statement);
    await statements.confirm(userId, companyId, statement, preview.fileHash);

    let rows = await statements.listTransactions(userId, companyId);
    const bySource = (sourceId: string) => {
      const found = rows.find((r) => r.transactionId === sourceId);
      if (!found) throw new Error(`Missing ${sourceId}`);
      return found;
    };

    expect(await expenses.countPendingReview(userId, companyId)).toBe(5);
    expect(bySource("tx-ref").eligibleTreatments).toEqual(["expense-refund", "other-income"]);
    expect(bySource("tx-div").eligibleTreatments).toEqual([
      "dividend",
      "owner-drawings",
      "tax-payment",
    ]);

    // Cross-company isolation
    await expect(
      treatments.recordTreatment(outsiderId, companyId, {
        approvalId: randomUUID(),
        transactionId: bySource("tx-inc").id,
        evidenceHash: bySource("tx-inc").evidenceHash,
        kind: "other-income",
      }),
    ).rejects.toMatchObject({ code: "not-found" });

    // 1) Record other income (and verify idempotent retry)
    const incApprovalId = randomUUID();
    const incInput = {
      approvalId: incApprovalId,
      transactionId: bySource("tx-inc").id,
      evidenceHash: bySource("tx-inc").evidenceHash,
      kind: "other-income" as const,
      note: "Savings interest",
    };
    const incFirst = await treatments.recordTreatment(userId, companyId, incInput);
    const incRetry = await treatments.recordTreatment(userId, companyId, incInput);
    expect(incRetry).toEqual(incFirst);

    // 2) Record expense
    await expenses.recordExpense(userId, companyId, {
      approvalId: randomUUID(),
      transactionId: bySource("tx-exp").id,
      evidenceHash: bySource("tx-exp").evidenceHash,
      category: "subscriptions",
      categoryName: "Subscriptions",
    });

    // 3) Record expense refund against subscriptions
    const refund = await treatments.recordTreatment(userId, companyId, {
      approvalId: randomUUID(),
      transactionId: bySource("tx-ref").id,
      evidenceHash: bySource("tx-ref").evidenceHash,
      kind: "expense-refund",
      category: "subscriptions",
      categoryName: "Subscriptions",
      note: "Duplicate billing refund",
    });

    // 4) Record dividend
    await treatments.recordTreatment(userId, companyId, {
      approvalId: randomUUID(),
      transactionId: bySource("tx-div").id,
      evidenceHash: bySource("tx-div").evidenceHash,
      kind: "dividend",
    });

    // 5) Record HMRC tax payment
    await treatments.recordTreatment(userId, companyId, {
      approvalId: randomUUID(),
      transactionId: bySource("tx-tax").id,
      evidenceHash: bySource("tx-tax").evidenceHash,
      kind: "tax-payment",
      note: "FY26 Corp Tax",
    });

    expect(await expenses.countPendingReview(userId, companyId)).toBe(0);

    // Verify P&L:
    // Income = 500.00 (other income), Expenses = 100.00 - 25.00 = 75.00, Profit = 425.00
    // Dividend (150.00) and Tax payment (50.00) do NOT inflate operating expenses!
    const pnl = await reporting.loadProfitAndLoss(userId, companyId, {
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(pnl.pendingReviewCount).toBe(0);
    expect(pnl.performance).toEqual([
      {
        currency: "GBP",
        income: { currency: "GBP", minorUnits: "50000" },
        expenses: { currency: "GBP", minorUnits: "7500" },
        profit: { currency: "GBP", minorUnits: "42500" },
      },
    ]);
    expect(pnl.otherIncome).toHaveLength(1);
    expect(pnl.spending).toEqual([
      {
        categoryId: "subscriptions",
        categoryName: "Subscriptions",
        amount: { currency: "GBP", minorUnits: "7500" },
      },
    ]);

    // Verify Balance Sheet:
    // Cash = 500 - 100 + 25 - 150 - 50 = 225.00 GBP
    // Retained earnings = 500 - 100 + 25 - 150 - 50 = 225.00 GBP
    const sheet = await balanceSheets.loadBalanceSheet(userId, companyId, "2026-11-30");
    expect(sheet.issues).toEqual([]);
    expect(sheet.lines.find((l) => l.account === "cash")?.amount).toEqual({
      currency: "GBP",
      minorUnits: "22500",
    });
    expect(sheet.lines.find((l) => l.account === "earnings")?.amount).toEqual({
      currency: "GBP",
      minorUnits: "22500",
    });

    // Reverse the refund treatment and confirm it returns to To review and preserves audit history
    await treatments.reverseTreatment(userId, companyId, {
      transactionId: bySource("tx-ref").id,
      treatmentId: refund.id,
      evidenceHash: bySource("tx-ref").evidenceHash,
      reason: "Actually a cashback credit",
    });
    expect(await expenses.countPendingReview(userId, companyId)).toBe(1);
    rows = await statements.listTransactions(userId, companyId);
    expect(bySource("tx-ref").treatment).toBeNull();
    expect(bySource("tx-ref").reversalHistory).toHaveLength(1);
    expect(bySource("tx-ref").reversalHistory?.[0]).toMatchObject({
      kind: "expense-refund",
      reason: "Actually a cashback credit",
      reversedByName: "Alex Founder",
    });

    // Reclassify tx-ref as other-income!
    await treatments.recordTreatment(userId, companyId, {
      approvalId: randomUUID(),
      transactionId: bySource("tx-ref").id,
      evidenceHash: bySource("tx-ref").evidenceHash,
      kind: "other-income",
    });
    const pnlAfterReclass = await reporting.loadProfitAndLoss(userId, companyId, {
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(pnlAfterReclass.performance[0]?.income.minorUnits).toBe("52500");
    expect(pnlAfterReclass.performance[0]?.expenses.minorUnits).toBe("10000");

    // Reverse an approved bank expense (even after a category change!) and re-approve it cleanly
    await expenses.changeExpenseCategories(userId, companyId, {
      approvalId: randomUUID(),
      category: "office",
      categoryName: "Office & communications",
      transactions: [
        {
          transactionId: bySource("tx-exp").id,
          evidenceHash: bySource("tx-exp").evidenceHash,
          category: "subscriptions",
          categoryName: "Subscriptions",
          categoryRevision: 0,
          approvalGeneration: 1,
        },
      ],
    });
    await treatments.reverseExpense(userId, companyId, {
      transactionId: bySource("tx-exp").id,
      evidenceHash: bySource("tx-exp").evidenceHash,
      approvalGeneration: 1,
      reason: "Wrongly booked as office expense",
    });
    expect(await expenses.countPendingReview(userId, companyId)).toBe(1);
    rows = await statements.listTransactions(userId, companyId);
    expect(bySource("tx-exp").expenseCategory).toBeNull();
    expect(bySource("tx-exp").reviewable).toBe(true);
    expect(bySource("tx-exp").reversalHistory?.[0]).toMatchObject({
      kind: "expense",
      reason: "Wrongly booked as office expense",
    });

    // Re-approve tx-exp under payroll category -> must reactivate cleanly with payroll category!
    await expenses.recordExpense(userId, companyId, {
      approvalId: randomUUID(),
      transactionId: bySource("tx-exp").id,
      evidenceHash: bySource("tx-exp").evidenceHash,
      category: "payroll",
      categoryName: "Director salary & payroll",
    });
    rows = await statements.listTransactions(userId, companyId);
    expect(bySource("tx-exp").expenseCategory).toBe("payroll");
    expect(bySource("tx-exp").expenseCategoryName).toBe("Director salary & payroll");
    expect(await expenses.countPendingReview(userId, companyId)).toBe(0);
  });

  it("enforces UK Ltd dividend gating, stale hashes, outsider isolation, double-reversal rejection and mutual exclusion races", async () => {
    const companies = companyStore(database);
    const statements = statementStore(database);
    const expenses = expenseStore(database);
    const treatments = bankTreatmentStore(database);

    const co = await companies.createCompany(userId, "Unconfirmed Treatment Co");
    const statementCsv = csv([
      [
        "2026-11-10",
        "tx-out",
        "TRANSFER",
        "COMPLETED",
        "HMRC OR DIVIDEND",
        "",
        "Main GBP",
        "GBP",
        "-200.00",
        "-200.00",
        "GBP",
        "-200.00",
        "0.00",
        "GBP",
        "-200.00",
        "",
      ],
    ]);
    const preview = await statements.preview(userId, co.id, statementCsv);
    await statements.confirm(userId, co.id, statementCsv, preview.fileHash);
    const [tx] = await statements.listTransactions(userId, co.id);
    if (!tx) throw new Error("Expected transaction");

    // Dividend requires UK Ltd business profile
    await expect(
      treatments.recordTreatment(userId, co.id, {
        approvalId: randomUUID(),
        transactionId: tx.id,
        evidenceHash: tx.evidenceHash,
        kind: "dividend",
      }),
    ).rejects.toThrow();

    // Stale evidenceHash rejected
    await expect(
      treatments.recordTreatment(userId, co.id, {
        approvalId: randomUUID(),
        transactionId: tx.id,
        evidenceHash: "stale-hash",
        kind: "tax-payment",
      }),
    ).rejects.toThrow();

    // Concurrent race between recordTreatment and recordExpense allows exactly one winner
    const [treatRes, expRes] = await Promise.allSettled([
      treatments.recordTreatment(userId, co.id, {
        approvalId: randomUUID(),
        transactionId: tx.id,
        evidenceHash: tx.evidenceHash,
        kind: "tax-payment",
      }),
      expenses.recordExpense(userId, co.id, {
        approvalId: randomUUID(),
        transactionId: tx.id,
        evidenceHash: tx.evidenceHash,
        category: "office",
        categoryName: "Office & communications",
      }),
    ]);
    const winners = [treatRes, expRes].filter((r) => r.status === "fulfilled");
    expect(winners).toHaveLength(1);

    // Outsider cannot reverse either classification
    if (treatRes.status === "fulfilled") {
      await expect(
        treatments.reverseTreatment(outsiderId, co.id, {
          transactionId: tx.id,
          treatmentId: treatRes.value.id,
          evidenceHash: tx.evidenceHash,
          reason: "Unauthorized",
        }),
      ).rejects.toThrow();

      await treatments.reverseTreatment(userId, co.id, {
        transactionId: tx.id,
        treatmentId: treatRes.value.id,
        evidenceHash: tx.evidenceHash,
        reason: "First reversal",
      });
      // Double-reversing the same treatment is rejected
      await expect(
        treatments.reverseTreatment(userId, co.id, {
          transactionId: tx.id,
          treatmentId: treatRes.value.id,
          evidenceHash: tx.evidenceHash,
          reason: "Second reversal",
        }),
      ).rejects.toThrow();
    } else {
      await expect(
        treatments.reverseExpense(outsiderId, co.id, {
          transactionId: tx.id,
          evidenceHash: tx.evidenceHash,
          approvalGeneration: 1,
          reason: "Unauthorized",
        }),
      ).rejects.toThrow();
    }
  });
});
