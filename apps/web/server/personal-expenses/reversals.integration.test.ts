import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  RecordPersonalExpenseInput,
  ReversePersonalExpenseInput,
} from "../../lib/personal-expenses";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { receiptStore } from "../receipts/store";
import { personalExpenseStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Personal expense reversals", () => {
  const schema = `personal_reversal_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const store = personalExpenseStore(database);
  const receipts = receiptStore(database);
  const companies = companyStore(database);
  const user = randomUUID();
  const other = randomUUID();
  const outsider = randomUUID();
  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    for (const [id, name] of [
      [user, "Synthetic founder"],
      [other, "Other founder"],
      [outsider, "Outsider"],
    ])
      await database.query(
        'INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
        [id, name, `${id}@example.test`],
      );
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  async function company() {
    return (
      await companies.createCompany(user, "Reversal company", {
        countryCode: "GB",
        businessType: "limited-company",
      })
    ).id;
  }
  function input(receiptId: string | null = null): RecordPersonalExpenseInput {
    return {
      approvalId: randomUUID(),
      supplier: "Synthetic Hosting",
      date: "2026-11-15",
      amount: { currency: "GBP", minorUnits: "2400" },
      category: "subscriptions",
      categoryName: "Subscriptions",
      purpose: "Hosting for the company website",
      receiptId,
    };
  }
  async function receipt(companyId: string) {
    return receipts.uploadReceipt(
      user,
      companyId,
      new File([`%PDF-1.4\n${randomUUID()}\n%%EOF`], "hosting.pdf", { type: "application/pdf" }),
    );
  }
  function reversal(expense: {
    id: string;
    amount: ReversePersonalExpenseInput["amount"];
  }): ReversePersonalExpenseInput {
    return {
      expenseId: expense.id,
      amount: expense.amount,
      reason: "Duplicate of the imported bank expense",
    };
  }

  it("preserves original evidence and payer, records one reversal, and releases every receipt for reuse", async () => {
    const companyId = await company();
    await database.query(
      "INSERT INTO company_member(company_id,user_id,role) VALUES($1,$2,'owner')",
      [companyId, other],
    );
    const first = await receipt(companyId);
    const second = await receipt(companyId);
    const request = input(first.id);
    const expense = await store.recordPersonalExpense(user, companyId, request);
    await receipts.attachPersonalReceipt(user, companyId, second.id, expense.id);
    const original = (
      await database.query("SELECT * FROM personal_expense WHERE id=$1", [expense.id])
    ).rows[0];
    await Promise.all([
      store.reversePersonalExpense(other, companyId, reversal(expense)),
      store.reversePersonalExpense(other, companyId, reversal(expense)),
    ]);
    const listed = (await store.listPersonalExpenses(user, companyId))[0];
    expect(listed).toMatchObject({
      ...expense,
      reversal: {
        reason: reversal(expense).reason,
        reversedByName: "Other founder",
        reversedAt: expect.any(String),
      },
    });
    expect(
      (await database.query("SELECT * FROM personal_expense WHERE id=$1", [expense.id])).rows,
    ).toEqual([original]);
    expect(
      (
        await database.query(
          "SELECT count(*)::int count FROM personal_expense_reversal WHERE company_id=$1",
          [companyId],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    expect(await receipts.listReceipts(user, companyId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.id, personalExpenseId: null }),
        expect.objectContaining({ id: second.id, personalExpenseId: null }),
      ]),
    );
    for (const document of [first, second]) {
      const history = (
        await database.query(
          "SELECT personal_expense_id, previous_personal_expense_id, changed_by FROM receipt_link_event WHERE receipt_id=$1 ORDER BY changed_at",
          [document.id],
        )
      ).rows;
      expect(history).toEqual([
        { personal_expense_id: expense.id, previous_personal_expense_id: null, changed_by: user },
        { personal_expense_id: null, previous_personal_expense_id: expense.id, changed_by: other },
      ]);
    }
    const replacement = await store.recordPersonalExpense(user, companyId, input(first.id));
    expect(replacement.id).not.toBe(expense.id);
    expect(await store.recordPersonalExpense(user, companyId, request)).toEqual(listed);
    expect(
      (await receipts.readReceiptFile(user, companyId, first.id)).receipt.personalExpenseId,
    ).toBe(replacement.id);
    await expect(
      store.reversePersonalExpense(user, companyId, reversal(expense)),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      store.reversePersonalExpense(other, companyId, {
        ...reversal(expense),
        reason: "Different reason",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("revalidates membership, company scope, reviewed amount and reason before changing evidence", async () => {
    const companyId = await company();
    const document = await receipt(companyId);
    const expense = await store.recordPersonalExpense(user, companyId, input(document.id));
    await expect(
      store.reversePersonalExpense(outsider, companyId, reversal(expense)),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      store.reversePersonalExpense(user, await company(), reversal(expense)),
    ).rejects.toMatchObject({ code: "not-found" });
    for (const change of [
      { amount: { currency: "GBP", minorUnits: "2401" } },
      { amount: { currency: "EUR", minorUnits: "2400" } },
    ] satisfies Partial<ReversePersonalExpenseInput>[])
      await expect(
        store.reversePersonalExpense(user, companyId, { ...reversal(expense), ...change }),
      ).rejects.toMatchObject({ code: "conflict" });
    for (const change of [
      { reason: " " },
      { reason: "x".repeat(1001) },
      { amount: { currency: "GBP", minorUnits: "0" } },
      { amount: { currency: "GBP", minorUnits: "1.5" } },
    ] satisfies Partial<ReversePersonalExpenseInput>[])
      await expect(
        store.reversePersonalExpense(user, companyId, { ...reversal(expense), ...change }),
      ).rejects.toMatchObject({ code: "validation" });
    expect(
      (
        await database.query("SELECT * FROM personal_expense_reversal WHERE company_id=$1", [
          companyId,
        ])
      ).rows,
    ).toEqual([]);
    expect((await receipts.listReceipts(user, companyId))[0]?.personalExpenseId).toBe(expense.id);
    await store.reversePersonalExpense(user, companyId, reversal(expense));
    await database.query("DELETE FROM company_member WHERE company_id=$1 AND user_id=$2", [
      companyId,
      user,
    ]);
    await expect(
      store.reversePersonalExpense(user, companyId, reversal(expense)),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("serializes concurrent attachments with reversal and rejects future links", async () => {
    const companyId = await company();
    const expense = await store.recordPersonalExpense(user, companyId, input());
    const documents = await Promise.all(Array.from({ length: 4 }, () => receipt(companyId)));
    const outcomes = await Promise.allSettled([
      ...documents.map((document) =>
        receipts.attachPersonalReceipt(user, companyId, document.id, expense.id),
      ),
      store.reversePersonalExpense(user, companyId, reversal(expense)),
    ]);
    expect(outcomes.at(-1)?.status).toBe("fulfilled");
    expect(
      (await receipts.listReceipts(user, companyId)).every(
        (document) => document.personalExpenseId === null,
      ),
    ).toBe(true);
    for (const document of documents)
      await expect(
        receipts.attachPersonalReceipt(user, companyId, document.id, expense.id),
      ).rejects.toMatchObject({ code: "conflict" });
  });
});
