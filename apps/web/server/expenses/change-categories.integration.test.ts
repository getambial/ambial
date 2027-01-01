import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChangeExpenseCategoriesInput } from "../../lib/expenses";
import type { ImportedStatementRow } from "../../lib/statement-import";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { statementStore } from "../imports/statement-store";
import { reportingStore } from "../reporting/store";
import { expenseStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const period = { from: "2026-11-01", to: "2026-11-30" };

describe.skipIf(!databaseUrl)("Approved bank expense category changes", () => {
  const schema = `expense_category_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const user = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $2, $5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [
        user,
        "Synthetic founder",
        "category-founder@example.test",
        outsider,
        "category-other@example.test",
      ],
    );
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  async function setup() {
    const companyId = (await companyStore(database).createCompany(user, "Category company")).id;
    const csv = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      "2026-11-03,card-1,CARD_PAYMENT,COMPLETED,Synthetic expense 1,,GBP wallet,GBP,-10.50,-10.50,GBP,-10.50,0.00,GBP,100.00,",
      "2026-11-03,card-2,CARD_PAYMENT,COMPLETED,Synthetic expense 2,,GBP wallet,GBP,-10.50,-10.50,GBP,-10.50,0.00,GBP,110.50,",
      "2026-11-03,card-3,CARD_PAYMENT,COMPLETED,Synthetic expense 3,,GBP wallet,GBP,-10.50,-10.50,GBP,-10.50,0.00,GBP,121.00,",
    ].join("\n");
    const preview = await statements.preview(user, companyId, csv);
    await statements.confirm(user, companyId, csv, preview.fileHash);
    const transactions = await statements.listTransactions(user, companyId);
    const first = transactions[0];
    if (!first) throw new Error("Missing synthetic expense.");
    const single = {
      approvalId: randomUUID(),
      transactionId: first.id,
      evidenceHash: first.evidenceHash,
      category: "subscriptions",
      categoryName: "Subscriptions",
    };
    await expenses.recordExpense(user, companyId, single);
    const batch = {
      approvalId: randomUUID(),
      category: "subscriptions",
      categoryName: "Subscriptions",
      transactions: transactions
        .slice(1)
        .map(({ id, evidenceHash }) => ({ transactionId: id, evidenceHash })),
    };
    await expenses.recordExpenses(user, companyId, batch);
    return { companyId, single, batch };
  }
  function confirmation(
    rows: ImportedStatementRow[],
    category = "office",
    categoryName = "Office & communications",
  ): ChangeExpenseCategoriesInput {
    return {
      approvalId: randomUUID(),
      category,
      categoryName,
      transactions: rows.map((row) => {
        if (!row.expenseCategory || !row.expenseCategoryName)
          throw new Error("Missing approved category.");
        return {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          category: row.expenseCategory,
          categoryName: row.expenseCategoryName,
          categoryRevision: row.expenseCategoryRevision ?? 0,
          approvalGeneration: row.expenseApprovalGeneration ?? 1,
        };
      }),
    };
  }
  async function history(companyId: string) {
    return (
      await database.query(
        "SELECT * FROM statement_expense_category_change WHERE company_id=$1 ORDER BY transaction_id,revision",
        [companyId],
      )
    ).rows;
  }
  async function originals(companyId: string) {
    return (
      await database.query(
        "SELECT * FROM statement_expense WHERE company_id=$1 ORDER BY transaction_id",
        [companyId],
      )
    ).rows;
  }
  async function unchanged(companyId: string) {
    expect(await history(companyId)).toEqual([]);
    expect(
      (
        await database.query(
          "SELECT * FROM statement_expense_category_approval WHERE company_id=$1",
          [companyId],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await statements.listTransactions(user, companyId)).every(
        (row) => row.expenseCategory === "subscriptions",
      ),
    ).toBe(true);
  }

  it("preserves original evidence and approvals while every report uses the effective category", async () => {
    const { companyId, single, batch } = await setup();
    const before = await originals(companyId);
    const rows = await statements.listTransactions(user, companyId);
    const wallets = await statements.listWallets(user, companyId);
    const input = confirmation(rows);
    await expenses.changeExpenseCategories(user, companyId, input);
    expect(await originals(companyId)).toEqual(before);
    expect(await statements.listWallets(user, companyId)).toEqual(wallets);
    expect(await history(companyId)).toMatchObject(
      rows.map(() => ({
        revision: 1,
        from_category: "subscriptions",
        from_category_name: "Subscriptions",
        to_category: "office",
        to_category_name: "Office & communications",
        changed_by: user,
        approval_id: input.approvalId,
      })),
    );
    expect((await history(companyId)).every((row) => row.changed_at instanceof Date)).toBe(true);
    const current = await statements.listTransactions(user, companyId);
    expect(current).toMatchObject(
      rows.map(() => ({
        expenseCategory: "office",
        expenseCategoryRevision: 1,
        reviewable: false,
      })),
    );
    expect(current[0]?.expenseCategoryHistory).toMatchObject([
      {
        revision: 1,
        fromCategoryName: "Subscriptions",
        toCategoryName: "Office & communications",
        changedByName: "Synthetic founder",
      },
    ]);
    expect((await expenses.loadExpenseReport(user, companyId, period)).approved).toMatchObject(
      rows.map(() => ({ category: "office", amount: { currency: "GBP", minorUnits: "1050" } })),
    );
    const report = await reportingStore(database).loadProfitAndLoss(user, companyId, period);
    expect(report.approvedTransactions).toMatchObject(rows.map(() => ({ category: "office" })));
    expect(report.spending).toMatchObject([{ categoryId: "office" }]);
    const overview = await reportingStore(database).loadReportOverview(user, companyId, period);
    expect(overview.spending).toMatchObject([{ categoryId: "office" }]);
    expect(await expenses.recordExpense(user, companyId, single)).toMatchObject({
      category: "office",
    });
    await expenses.recordExpenses(user, companyId, batch);
    await expect(
      expenses.recordExpense(user, companyId, {
        ...single,
        category: "office",
        categoryName: "Office & communications",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await originals(companyId)).toEqual(before);
    expect(await history(companyId)).toHaveLength(3);
  });

  it("makes exact retries idempotent and never replays them over a later correction", async () => {
    const { companyId } = await setup();
    const input = confirmation(await statements.listTransactions(user, companyId));
    await Promise.all([
      expenses.changeExpenseCategories(user, companyId, input),
      expenses.changeExpenseCategories(user, companyId, {
        ...input,
        transactions: [...input.transactions].reverse(),
      }),
    ]);
    expect(await history(companyId)).toHaveLength(3);
    const back = confirmation(
      await statements.listTransactions(user, companyId),
      "subscriptions",
      "Subscriptions",
    );
    await expenses.changeExpenseCategories(user, companyId, back);
    await expenses.changeExpenseCategories(user, companyId, input);
    expect(await history(companyId)).toHaveLength(6);
    expect(
      (await statements.listTransactions(user, companyId)).every(
        (row) => row.expenseCategory === "subscriptions" && row.expenseCategoryRevision === 2,
      ),
    ).toBe(true);
    await database.query(
      "UPDATE company_expense_category SET name='Renamed target',archived=true WHERE company_id=$1 AND id='office'",
      [companyId],
    );
    await expenses.changeExpenseCategories(user, companyId, input);
    expect(await history(companyId)).toHaveLength(6);
    await expect(
      expenses.changeExpenseCategories(user, companyId, {
        ...input,
        approvalId: randomUUID(),
        category: "other",
        categoryName: "Other",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      expenses.changeExpenseCategories(user, companyId, {
        ...input,
        transactions: input.transactions.slice(0, 1),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      expenses.changeExpenseCategories(user, companyId, {
        ...input,
        category: "other",
        categoryName: "Other",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("rolls back the entire selection on stale evidence, revision, source name, or unavailable approval", async () => {
    const { companyId } = await setup();
    const input = confirmation(await statements.listTransactions(user, companyId));
    for (const patch of [
      { evidenceHash: "stale" },
      { category: "other" },
      { categoryRevision: 1 },
      { categoryName: "Renamed" },
      { transactionId: "unavailable" },
    ]) {
      const changed = input.transactions.map((row, index) =>
        index === 1 ? { ...row, ...patch } : row,
      );
      await expect(
        expenses.changeExpenseCategories(user, companyId, { ...input, transactions: changed }),
      ).rejects.toBeInstanceOf(Error);
      await unchanged(companyId);
    }
    const pending = input.transactions[1];
    if (!pending) throw new Error("Missing synthetic selection.");
    await database.query("DELETE FROM statement_expense WHERE transaction_id=$1", [
      pending.transactionId,
    ]);
    await expect(expenses.changeExpenseCategories(user, companyId, input)).rejects.toMatchObject({
      code: "not-found",
    });
    expect(await history(companyId)).toEqual([]);
  });

  it("checks membership and company ownership before changing categories or accepting retries", async () => {
    const { companyId } = await setup();
    const input = confirmation(await statements.listTransactions(user, companyId));
    const otherCompany = (await companyStore(database).createCompany(user, "Another company")).id;
    await expect(
      expenses.changeExpenseCategories(outsider, companyId, input),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(expenses.changeExpenseCategories(user, otherCompany, input)).rejects.toMatchObject(
      { code: "not-found" },
    );
    await unchanged(companyId);
    await expenses.changeExpenseCategories(user, companyId, input);
    await database.query("DELETE FROM company_member WHERE company_id=$1 AND user_id=$2", [
      companyId,
      user,
    ]);
    await expect(expenses.changeExpenseCategories(user, companyId, input)).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("rejects renamed, archived and cross-company targets while allowing an archived source", async () => {
    const { companyId } = await setup();
    const input = confirmation(await statements.listTransactions(user, companyId));
    await expect(
      expenses.changeExpenseCategories(user, companyId, {
        ...input,
        categoryName: "Old office name",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await database.query(
      "UPDATE company_expense_category SET archived=true WHERE company_id=$1 AND id='office'",
      [companyId],
    );
    await expect(expenses.changeExpenseCategories(user, companyId, input)).rejects.toMatchObject({
      code: "validation",
    });
    const otherCompany = (await companyStore(database).createCompany(user, "Category owner")).id;
    await database.query(
      "INSERT INTO company_expense_category (company_id,id,name,group_key) VALUES ($1,'private-category','Private','other')",
      [otherCompany],
    );
    await expect(
      expenses.changeExpenseCategories(user, companyId, {
        ...input,
        category: "private-category",
        categoryName: "Private",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await unchanged(companyId);
    await database.query(
      "UPDATE company_expense_category SET archived=false WHERE company_id=$1 AND id='office'",
      [companyId],
    );
    await database.query(
      "UPDATE company_expense_category SET name='Renamed source',archived=true WHERE company_id=$1 AND id='subscriptions'",
      [companyId],
    );
    await expect(expenses.changeExpenseCategories(user, companyId, input)).rejects.toMatchObject({
      code: "conflict",
    });
    await expenses.changeExpenseCategories(
      user,
      companyId,
      confirmation(await statements.listTransactions(user, companyId)),
    );
    expect(await history(companyId)).toMatchObject(
      input.transactions.map(() => ({ from_category_name: "Renamed source" })),
    );
  });

  it("serialises overlapping confirmations so only one complete selection changes", async () => {
    const { companyId } = await setup();
    const rows = await statements.listTransactions(user, companyId);
    const input = confirmation(rows.slice(0, 2));
    const other = confirmation(rows.slice(1), "other", "Other");
    const results = await Promise.allSettled([
      expenses.changeExpenseCategories(user, companyId, input),
      expenses.changeExpenseCategories(user, companyId, other),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { code: "conflict" } },
    ]);
    expect(await history(companyId)).toHaveLength(2);
    expect(
      (
        await database.query(
          "SELECT * FROM statement_expense_category_approval WHERE company_id=$1",
          [companyId],
        )
      ).rows,
    ).toHaveLength(1);
  });

  it("validates same-target rows without adding redundant history, and rejects an entirely unchanged selection", async () => {
    const { companyId } = await setup();
    const first = confirmation((await statements.listTransactions(user, companyId)).slice(0, 1));
    await expenses.changeExpenseCategories(user, companyId, first);
    const mixed = confirmation(await statements.listTransactions(user, companyId));
    const stale = mixed.transactions.map((row, index) =>
      index === 0 ? { ...row, categoryRevision: 0 } : row,
    );
    await expect(
      expenses.changeExpenseCategories(user, companyId, { ...mixed, transactions: stale }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await history(companyId)).toHaveLength(1);
    await expenses.changeExpenseCategories(user, companyId, mixed);
    expect(await history(companyId)).toHaveLength(3);
    await expect(
      expenses.changeExpenseCategories(
        user,
        companyId,
        confirmation(await statements.listTransactions(user, companyId)),
      ),
    ).rejects.toMatchObject({ code: "validation" });
    expect(await history(companyId)).toHaveLength(3);
  });

  it("rejects invalid confirmation shapes and prevents editing or deleting history", async () => {
    const { companyId } = await setup();
    const input = confirmation(await statements.listTransactions(user, companyId));
    for (const invalid of [
      { ...input, approvalId: "" },
      { ...input, transactions: [] },
      { ...input, transactions: [...input.transactions, ...input.transactions] },
      ...[-1, 0.5, 2147483647].map((categoryRevision) => ({
        ...input,
        transactions: input.transactions.map((row) => ({ ...row, categoryRevision })),
      })),
    ]) {
      await expect(
        expenses.changeExpenseCategories(user, companyId, invalid),
      ).rejects.toMatchObject({ code: "validation" });
    }
    await unchanged(companyId);
    await expenses.changeExpenseCategories(user, companyId, input);
    for (const table of [
      "statement_expense_category_change",
      "statement_expense_category_approval",
    ]) {
      await expect(
        database.query(`DELETE FROM ${table} WHERE company_id=$1`, [companyId]),
      ).rejects.toThrow("immutable");
      await expect(
        database.query(`UPDATE ${table} SET approval_id='changed' WHERE company_id=$1`, [
          companyId,
        ]),
      ).rejects.toThrow("immutable");
    }
    expect(await history(companyId)).toHaveLength(3);
  });
});
