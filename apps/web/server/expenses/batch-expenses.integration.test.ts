import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RecordExpensesInput } from "../../lib/expenses";
import type { ImportedStatementRow } from "../../lib/statement-import";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { statementStore } from "../imports/statement-store";
import { expenseStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Batch expense confirmations", () => {
  const schema = `batch_expense_test_${randomUUID().replaceAll("-", "")}`;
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
        "batch-founder@example.test",
        outsider,
        "batch-other@example.test",
      ],
    );
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  async function setup(count = 3) {
    const companyId = (await companyStore(database).createCompany(user, "Batch expense company"))
      .id;
    const input = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      ...Array.from({ length: count }, (_, index) => {
        const balance = 10000n + BigInt(index) * 1050n;
        return `2026-11-03,card-${index},CARD_PAYMENT,COMPLETED,Synthetic expense ${index},,GBP wallet,GBP,-10.50,-10.50,GBP,-10.50,0.00,GBP,${balance / 100n}.${String(balance % 100n).padStart(2, "0")},`;
      }),
    ].join("\n");
    const preview = await statements.preview(user, companyId, input);
    await statements.confirm(user, companyId, input, preview.fileHash);
    const transactions = await statements.listTransactions(user, companyId);
    return { companyId, transactions };
  }
  function reviewed(transactions: ImportedStatementRow[]): RecordExpensesInput {
    return {
      approvalId: randomUUID(),
      transactions: transactions.map((transaction) => ({
        transactionId: transaction.id,
        evidenceHash: transaction.evidenceHash,
      })),
      category: "subscriptions",
      categoryName: "Subscriptions",
      expenseDescription: "  Company hosting  ",
    };
  }
  function selected(input: RecordExpensesInput) {
    const transaction = input.transactions[1];
    if (!transaction) throw new Error("Missing synthetic transaction.");
    return transaction;
  }
  async function saved(companyId: string) {
    const result = await database.query(
      "SELECT transaction_id, evidence_hash, category, minor_units, description, expense_description, approved_by FROM statement_expense WHERE company_id = $1 ORDER BY transaction_id",
      [companyId],
    );
    return result.rows;
  }
  async function receipts(companyId: string) {
    const result = await database.query(
      "SELECT approval_id FROM statement_expense_batch_approval WHERE company_id = $1",
      [companyId],
    );
    return result.rows;
  }

  it("records separate expenses with their original evidence and allows only the same confirmation to retry", async () => {
    const { companyId, transactions } = await setup();
    const input = reviewed(transactions);
    await expenses.recordExpenses(user, companyId, input);
    await expenses.recordExpenses(user, companyId, {
      ...input,
      transactions: [...input.transactions].reverse(),
      expenseDescription: "Company hosting",
    });
    expect(await saved(companyId)).toEqual(
      [...transactions]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((transaction) => ({
          transaction_id: transaction.id,
          evidence_hash: transaction.evidenceHash,
          category: "subscriptions",
          minor_units: "1050",
          description: transaction.description,
          expense_description: "Company hosting",
          approved_by: user,
        })),
    );
    expect(await receipts(companyId)).toEqual([{ approval_id: input.approvalId }]);
    expect(
      (await statements.listTransactions(user, companyId)).every((row) => !row.reviewable),
    ).toBe(true);
    await expect(
      expenses.recordExpenses(user, companyId, reviewed(transactions)),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("rejects changed confirmation contents, including category name and transaction membership", async () => {
    const { companyId, transactions } = await setup();
    const input = reviewed(transactions);
    await expenses.recordExpenses(user, companyId, input);
    for (const change of [
      { category: "travel", categoryName: "Travel" },
      { categoryName: "Another name" },
      { expenseDescription: "Another purpose" },
      { transactions: input.transactions.slice(1) },
      {
        transactions: input.transactions.map((transaction) => ({
          ...transaction,
          evidenceHash: "stale",
        })),
      },
    ]) {
      await expect(
        expenses.recordExpenses(user, companyId, { ...input, ...change }),
      ).rejects.toMatchObject({ code: "conflict" });
    }
    expect(await saved(companyId)).toHaveLength(3);
  });

  it("permits an exact retry after category rename and archive, while rechecking membership", async () => {
    const { companyId, transactions } = await setup();
    const input = reviewed(transactions);
    await expenses.recordExpenses(user, companyId, input);
    await database.query(
      "UPDATE company_expense_category SET name = 'Hosting', archived = true WHERE company_id = $1 AND id = 'subscriptions'",
      [companyId],
    );
    await expenses.recordExpenses(user, companyId, input);
    await expect(expenses.recordExpenses(outsider, companyId, input)).rejects.toMatchObject({
      code: "not-found",
    });
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      companyId,
      user,
    ]);
    await expect(expenses.recordExpenses(user, companyId, input)).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("rolls back the entire batch and receipt when any reviewed evidence is stale", async () => {
    const { companyId, transactions } = await setup();
    const input = reviewed(transactions);
    const stale = {
      ...input,
      transactions: input.transactions.map((transaction, index) => ({
        ...transaction,
        evidenceHash: index === 2 ? "stale" : transaction.evidenceHash,
      })),
    };
    await expect(expenses.recordExpenses(user, companyId, stale)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await saved(companyId)).toEqual([]);
    expect(await receipts(companyId)).toEqual([]);
    await expenses.recordExpenses(user, companyId, input);
    expect(await saved(companyId)).toHaveLength(3);
  });

  it("rejects a batch if a selected transaction was independently approved with identical details", async () => {
    const { companyId, transactions } = await setup();
    const input = reviewed(transactions);
    await expenses.recordExpense(user, companyId, { ...input, ...selected(input) });
    await expect(expenses.recordExpenses(user, companyId, input)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await saved(companyId)).toHaveLength(1);
    expect(await receipts(companyId)).toEqual([]);
  });

  it("rejects stale, archived and cross-company categories before recording any expense", async () => {
    const { companyId, transactions } = await setup();
    const input = reviewed(transactions);
    await expect(
      expenses.recordExpenses(user, companyId, { ...input, categoryName: "Stale category" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await database.query(
      "UPDATE company_expense_category SET archived = true WHERE company_id = $1 AND id = 'subscriptions'",
      [companyId],
    );
    await expect(expenses.recordExpenses(user, companyId, input)).rejects.toMatchObject({
      code: "validation",
    });
    const otherCompany = (await setup()).companyId;
    await database.query(
      "INSERT INTO company_expense_category (company_id, id, name, group_key) VALUES ($1, 'private-category', 'Private', 'other')",
      [otherCompany],
    );
    await expect(
      expenses.recordExpenses(user, companyId, {
        ...input,
        category: "private-category",
        categoryName: "Private",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(await saved(companyId)).toEqual([]);
    expect(await receipts(companyId)).toEqual([]);
  });

  it("rejects invalid eligibility, empty or repeated selections and invalid descriptions atomically", async () => {
    const { companyId, transactions } = await setup();
    const input = reviewed(transactions);
    for (const change of [
      { transactions: [] },
      { transactions: [...input.transactions, ...input.transactions] },
      { approvalId: " " },
      { expenseDescription: "x".repeat(1001) },
    ])
      await expect(
        expenses.recordExpenses(user, companyId, { ...input, ...change }),
      ).rejects.toMatchObject({ code: "validation" });
    const invalid = { ...input, expenseDescription: "Valid" };
    Reflect.set(invalid, "expenseDescription", 123);
    await expect(expenses.recordExpenses(user, companyId, invalid)).rejects.toMatchObject({
      code: "validation",
    });
    await database.query(
      "UPDATE statement_transaction SET evidence = jsonb_set(evidence, '{type}', '\"topup\"'::jsonb) WHERE company_id = $1 AND id = $2",
      [companyId, selected(input).transactionId],
    );
    await expect(expenses.recordExpenses(user, companyId, input)).rejects.toMatchObject({
      code: "validation",
    });
    expect(await saved(companyId)).toEqual([]);
    expect(await receipts(companyId)).toEqual([]);
  });

  it("rejects missing and foreign transactions without partially recording the selection", async () => {
    const { companyId, transactions } = await setup();
    const other = await setup();
    const input = reviewed(transactions);
    await expect(expenses.recordExpenses(user, other.companyId, input)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      expenses.recordExpenses(user, companyId, {
        ...input,
        transactions: [...input.transactions, ...reviewed(other.transactions).transactions],
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      expenses.recordExpenses(user, companyId, {
        ...input,
        transactions: [
          ...input.transactions,
          { transactionId: "missing", evidenceHash: "missing" },
        ],
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(await saved(companyId)).toEqual([]);
    expect(await saved(other.companyId)).toEqual([]);
    expect(await receipts(companyId)).toEqual([]);
  });

  it("serializes concurrent retries of one confirmation", async () => {
    const { companyId, transactions } = await setup();
    const input = reviewed(transactions);
    await Promise.all([
      expenses.recordExpenses(user, companyId, input),
      expenses.recordExpenses(user, companyId, input),
    ]);
    expect(await saved(companyId)).toHaveLength(3);
    expect(await receipts(companyId)).toHaveLength(1);
  });

  it("serializes overlapping batches in opposite selection order and leaves the losing batch entirely pending", async () => {
    const { companyId, transactions } = await setup(4);
    const first = reviewed(transactions.slice(0, 3));
    const second = reviewed(transactions.slice(1).reverse());
    const results = await Promise.allSettled([
      expenses.recordExpenses(user, companyId, first),
      expenses.recordExpenses(user, companyId, second),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    const winner = results[0].status === "fulfilled" ? first : second;
    expect((await saved(companyId)).map((row) => row.transaction_id).sort()).toEqual(
      winner.transactions.map((row) => row.transactionId).sort(),
    );
    expect(await receipts(companyId)).toEqual([{ approval_id: winner.approvalId }]);
  });

  it("rejects concurrent reuse of a confirmation for different selections", async () => {
    const { companyId, transactions } = await setup(4);
    const first = reviewed(transactions.slice(0, 2));
    const second = { ...reviewed(transactions.slice(2)), approvalId: first.approvalId };
    const results = await Promise.allSettled([
      expenses.recordExpenses(user, companyId, first),
      expenses.recordExpenses(user, companyId, second),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect(await saved(companyId)).toHaveLength(2);
    expect(await receipts(companyId)).toHaveLength(1);
  });

  it("records a selection larger than a page without a batch cap", async () => {
    const { companyId, transactions } = await setup(201);
    await expenses.recordExpenses(user, companyId, reviewed(transactions));
    expect(await saved(companyId)).toHaveLength(201);
  });
});
