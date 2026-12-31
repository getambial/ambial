import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RecordPersonalExpenseInput } from "../../lib/personal-expenses";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { partyStore } from "../parties/store";
import { receiptStore } from "../receipts/store";
import { personalExpenseStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const profile = { countryCode: "GB", businessType: "uk-ltd" } as const;

describe.skipIf(!databaseUrl)("Personally paid expense persistence", () => {
  const schema = `personal_expense_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const store = personalExpenseStore(database);
  const receipts = receiptStore(database);
  const user = randomUUID();
  const other = randomUUID();
  const outsider = randomUUID();
  const companies = companyStore(database);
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
  async function company(confirmed = true) {
    return (
      await companies.createCompany(
        user,
        "Personal expense company",
        confirmed ? profile : undefined,
      )
    ).id;
  }
  function input(changes: Partial<RecordPersonalExpenseInput> = {}): RecordPersonalExpenseInput {
    return {
      approvalId: randomUUID(),
      supplier: "Synthetic Hosting",
      date: "2026-11-15",
      amount: { currency: "GBP", minorUnits: "2400" },
      category: "subscriptions",
      categoryName: "Subscriptions",
      purpose: "Hosting for the company website",
      receiptId: null,
      ...changes,
    };
  }
  async function receipt(companyId: string, marker = randomUUID()) {
    return receipts.uploadReceipt(
      user,
      companyId,
      new File([`%PDF-1.4\n${marker}\n%%EOF`], "hosting.pdf", { type: "application/pdf" }),
    );
  }

  it("records a positive personal expense without a receipt and retains each payer's identity", async () => {
    const companyId = await company();
    await database.query(
      "INSERT INTO company_member(company_id,user_id,role) VALUES($1,$2,'owner')",
      [companyId, other],
    );
    await partyStore(database).createParty(user, companyId, {
      kind: "director",
      displayName: "Other founder",
      linkedUserId: other,
    });
    const first = await store.recordPersonalExpense(user, companyId, input());
    const second = await store.recordPersonalExpense(
      other,
      companyId,
      input({ amount: { currency: "EUR", minorUnits: "900719925474099399" } }),
    );
    expect(first).toMatchObject({
      paidByName: "Synthetic founder",
      amount: { currency: "GBP", minorUnits: "2400" },
      categoryName: "Subscriptions",
    });
    expect(second).toMatchObject({
      paidByName: "Other founder",
      amount: { currency: "EUR", minorUnits: "900719925474099399" },
    });
    expect(await store.listPersonalExpenses(other, companyId)).toEqual(
      expect.arrayContaining([first, second]),
    );
    expect(
      (
        await database.query(
          "SELECT count(*)::int count FROM statement_expense WHERE company_id=$1",
          [companyId],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
    expect(
      (
        await database.query(
          "SELECT count(*)::int count FROM statement_transaction WHERE company_id=$1",
          [companyId],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
  });

  it("retries one confirmation exactly once and rejects reuse for different expense details", async () => {
    const companyId = await company();
    const request = input();
    const [first, retry] = await Promise.all([
      store.recordPersonalExpense(user, companyId, request),
      store.recordPersonalExpense(user, companyId, request),
    ]);
    expect(first).toEqual(retry);
    await expect(
      store.recordPersonalExpense(user, companyId, { ...request, purpose: "Different purpose" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await database.query(
      "UPDATE company_expense_category SET name='Renamed', archived=true WHERE company_id=$1 AND id='subscriptions'",
      [companyId],
    );
    expect(await store.recordPersonalExpense(user, companyId, request)).toMatchObject({
      id: first.id,
      categoryName: "Renamed",
    });
    expect(await store.listPersonalExpenses(user, companyId)).toHaveLength(1);
  });

  it("links receipt creation atomically, rejects competing approvals and preserves retry identity after unlinking", async () => {
    const companyId = await company();
    const document = await receipt(companyId);
    const request = input({ receiptId: document.id });
    const results = await Promise.allSettled([
      store.recordPersonalExpense(user, companyId, request),
      store.recordPersonalExpense(user, companyId, input({ receiptId: document.id })),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    const saved = (await store.listPersonalExpenses(user, companyId))[0];
    if (!saved) throw new Error("Synthetic personal expense missing");
    expect(
      (
        await database.query(
          "SELECT personal_expense_id, transaction_id FROM receipt WHERE id=$1",
          [document.id],
        )
      ).rows,
    ).toEqual([{ personal_expense_id: saved.id, transaction_id: null }]);
    expect(
      (
        await database.query(
          "SELECT personal_expense_id FROM receipt_link_event WHERE receipt_id=$1",
          [document.id],
        )
      ).rows,
    ).toEqual([{ personal_expense_id: saved.id }]);
    const original = (
      await database.query<{ approval_id: string }>(
        "SELECT approval_id FROM personal_expense WHERE id=$1",
        [saved.id],
      )
    ).rows[0];
    await database.query("UPDATE receipt SET personal_expense_id=NULL WHERE id=$1", [document.id]);
    expect(
      await store.recordPersonalExpense(user, companyId, {
        ...request,
        approvalId: original?.approval_id ?? "",
      }),
    ).toMatchObject({ id: saved.id });
    expect(
      (await database.query("SELECT personal_expense_id FROM receipt WHERE id=$1", [document.id]))
        .rows,
    ).toEqual([{ personal_expense_id: null }]);
    expect(await store.listPersonalExpenses(user, companyId)).toHaveLength(1);
  });

  it("enforces membership, company receipt scope and reviewed active categories", async () => {
    const companyId = await company();
    const otherCompanyId = await company();
    const document = await receipt(otherCompanyId);
    await expect(store.recordPersonalExpense(outsider, companyId, input())).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.listPersonalExpenses(outsider, companyId)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      store.recordPersonalExpense(user, companyId, input({ receiptId: document.id })),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      store.recordPersonalExpense(user, companyId, input({ categoryName: "Unreviewed name" })),
    ).rejects.toMatchObject({ code: "conflict" });
    await database.query(
      "UPDATE company_expense_category SET archived=true WHERE company_id=$1 AND id='subscriptions'",
      [companyId],
    );
    await expect(store.recordPersonalExpense(user, companyId, input())).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      store.recordPersonalExpense(user, await company(false), input()),
    ).rejects.toMatchObject({ code: "validation" });
    expect(await store.listPersonalExpenses(user, companyId)).toEqual([]);
  });

  it.each<Partial<RecordPersonalExpenseInput>>([
    { supplier: " " },
    { purpose: " " },
    { date: "2026-02-30" },
    { date: "9999-01-01" },
    { amount: { currency: "GBP", minorUnits: "0" } },
    { amount: { currency: "EUR", minorUnits: "-10" } },
    { amount: { currency: "GBP", minorUnits: "1.5" } },
    { approvalId: "" },
  ])("rejects malformed or nonpositive personal expense details %j", async (change) => {
    const companyId = await company();
    await expect(store.recordPersonalExpense(user, companyId, input(change))).rejects.toMatchObject(
      { code: "validation" },
    );
    expect(await store.listPersonalExpenses(user, companyId)).toEqual([]);
  });
});
