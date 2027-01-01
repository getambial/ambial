import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ImportedStatementRow } from "../../lib/statement-import";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { statementStore } from "../imports/statement-store";
import { expenseStore } from "./store";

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
function row(
  id: string,
  type = "CARD_PAYMENT",
  amount = "-10.50",
  date = "2026-11-03",
  currency = "GBP",
  balance = "100.00",
) {
  return [
    date,
    id,
    type,
    "COMPLETED",
    "Synthetic expense",
    "",
    `${currency} wallet`,
    currency,
    amount,
    amount,
    currency,
    amount,
    "0.00",
    currency,
    balance,
    "",
  ];
}
function csv(rows: string[][]) {
  return [headers, ...rows]
    .map((fields) => fields.map((field) => `"${field.replaceAll('"', '""')}"`).join(","))
    .join("\n");
}
function reviewed(
  transaction: ImportedStatementRow,
  category = "software",
  categoryName = category === "office" ? "Office" : "Software",
) {
  return {
    approvalId: `review-${transaction.id}`,
    transactionId: transaction.id,
    evidenceHash: transaction.evidenceHash,
    category,
    categoryName,
  };
}

describe.skipIf(!databaseUrl)("Approved statement expenses", () => {
  const schema = `expense_test_${randomUUID().replaceAll("-", "")}`;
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
        "expense-first@example.test",
        outsider,
        "expense-other@example.test",
      ],
    );
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  async function setup(rows = [row("card")]) {
    const companyId = (await companyStore(database).createCompany(user, "Expense company")).id;
    await database.query(
      "INSERT INTO company_expense_category (company_id, id, name, description, group_key, archived) VALUES ($1, 'software', 'Software', '', 'operating', false), ($1, 'office', 'Office', '', 'operating', false) ON CONFLICT (company_id, id) DO NOTHING",
      [companyId],
    );
    const input = csv(rows);
    const preview = await statements.preview(user, companyId, input);
    await statements.confirm(user, companyId, input, preview.fileHash);
    const transactions = await statements.listTransactions(user, companyId);
    const first = transactions[0];
    if (!first) throw new Error("Missing synthetic transaction.");
    return { companyId, input, transactions, first, fileHash: preview.fileHash };
  }

  it("records the reviewed amount once with audit details and leaves statement evidence intact", async () => {
    const { companyId, first, input, fileHash } = await setup();
    expect(first).toMatchObject({ reviewable: true, expenseCategory: null });
    const expense = await expenses.recordExpense(user, companyId, reviewed(first));
    expect(expense).toEqual({
      transactionId: first.id,
      description: "Synthetic expense",
      date: "2026-11-03",
      category: "software",
      categoryName: "Software",
      amount: { currency: "GBP", minorUnits: "1050" },
    });
    expect(await expenses.recordExpense(user, companyId, reviewed(first))).toEqual(expense);
    expect(await statements.confirm(user, companyId, input, fileHash)).toEqual({
      importedCount: 0,
      duplicateCount: 1,
    });
    const saved = (await statements.listTransactions(user, companyId))[0];
    expect(saved).toMatchObject({
      expenseCategory: "software",
      expenseCategoryName: "Software",
      reviewable: false,
      evidenceHash: first.evidenceHash,
      amount: first.amount,
      fee: first.fee,
    });
    const audit = await database.query(
      "SELECT approved_by, evidence_hash, count(*) OVER ()::integer AS total FROM statement_expense WHERE company_id = $1",
      [companyId],
    );
    expect(audit.rows).toEqual([
      { approved_by: user, evidence_hash: first.evidenceHash, total: 1 },
    ]);
  });

  it("imports an outgoing supplier transfer for one expense approval without changing wallet evidence", async () => {
    const { companyId, first, input, fileHash } = await setup([row("supplier", "TRANSFER")]);
    const period = { from: "2026-11-01", to: "2026-11-30" };
    const wallets = await statements.listWallets(user, companyId);
    expect(first).toMatchObject({
      type: "TRANSFER",
      reviewable: true,
      expenseCategory: null,
      expenseAmount: { currency: "GBP", minorUnits: "1050" },
    });
    expect(await expenses.loadExpenseReport(user, companyId, period)).toEqual({
      approved: [],
      pendingCount: 1,
    });
    const confirmation = { ...reviewed(first), expenseDescription: "Supplier hosting" };
    await expect(
      expenses.recordExpense(user, companyId, { ...confirmation, evidenceHash: "stale" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(expenses.recordExpense(outsider, companyId, confirmation)).rejects.toMatchObject({
      code: "not-found",
    });
    const approved = await expenses.recordExpense(user, companyId, confirmation);
    expect(approved).toEqual({
      transactionId: first.id,
      description: "Synthetic expense",
      expenseDescription: "Supplier hosting",
      date: "2026-11-03",
      category: "software",
      categoryName: "Software",
      amount: { currency: "GBP", minorUnits: "1050" },
    });
    expect(await expenses.recordExpense(user, companyId, confirmation)).toEqual(approved);
    expect(await expenses.loadExpenseReport(user, companyId, period)).toEqual({
      approved: [approved],
      pendingCount: 0,
    });
    expect(await statements.confirm(user, companyId, input, fileHash)).toEqual({
      importedCount: 0,
      duplicateCount: 1,
    });
    expect(await statements.listWallets(user, companyId)).toEqual(wallets);
    const { eligibleTreatments: _eligible, ...beforeApproval } = first;
    expect(await statements.listTransactions(user, companyId)).toEqual([
      {
        ...beforeApproval,
        reviewable: false,
        repaymentEligible: false,
        expenseCategory: "software",
        expenseCategoryName: "Software",
        expenseApprovalGeneration: 1,
        expenseCategoryRevision: 0,
        expenseCategoryHistory: [],
        expenseDescription: "Supplier hosting",
      },
    ]);
    expect(
      (
        await database.query(
          "SELECT approved_by, evidence_hash, minor_units FROM statement_expense WHERE company_id = $1",
          [companyId],
        )
      ).rows,
    ).toEqual([{ approved_by: user, evidence_hash: first.evidenceHash, minor_units: "1050" }]);
  });

  it("rejects transfer fees and FX evidence in single and batch approvals without approving other selections", async () => {
    const withFee = row("transfer-fee", "TRANSFER", "-11.50", "2026-11-03", "GBP", "110.50");
    withFee[9] = "-10.50";
    withFee[12] = "-1.00";
    const foreignOriginal = row(
      "transfer-fx-original",
      "TRANSFER",
      "-10.50",
      "2026-11-03",
      "GBP",
      "122.00",
    );
    foreignOriginal[10] = "EUR";
    foreignOriginal[11] = "-12.00";
    const withRate = row("transfer-fx-rate", "TRANSFER", "-10.50", "2026-11-03", "GBP", "132.50");
    withRate[15] = "1.18";
    const changedPayment = row(
      "transfer-payment-mismatch",
      "TRANSFER",
      "-10.50",
      "2026-11-03",
      "GBP",
      "143.00",
    );
    changedPayment[9] = "-10.00";
    const { companyId, transactions } = await setup([
      row("clean-transfer", "TRANSFER"),
      withFee,
      foreignOriginal,
      withRate,
      changedPayment,
    ]);
    const clean = transactions.find(
      (transaction) => transaction.transactionId === "clean-transfer",
    );
    if (!clean) throw new Error("Missing synthetic supplier transfer.");
    for (const transaction of transactions.filter((item) => item.id !== clean.id)) {
      expect(transaction).toMatchObject({ reviewable: false, expenseAmount: null });
      await expect(
        expenses.recordExpense(user, companyId, reviewed(transaction)),
      ).rejects.toMatchObject({ code: "validation" });
      await expect(
        expenses.recordExpenses(user, companyId, {
          ...reviewed(clean),
          approvalId: randomUUID(),
          transactions: [clean, transaction].map(({ id, evidenceHash }) => ({
            transactionId: id,
            evidenceHash,
          })),
        }),
      ).rejects.toMatchObject({ code: "validation" });
    }
    expect(
      await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }),
    ).toEqual({ approved: [], pendingCount: 1 });
    expect(
      (
        await database.query(
          "SELECT approval_id FROM statement_expense_batch_approval WHERE company_id = $1",
          [companyId],
        )
      ).rows,
    ).toEqual([]);
  });

  it("reviews a standalone fee once while exchange principals and embedded fees remain outside expenses", async () => {
    const fee = row("account-fee", "FEE", "-5.00", "2026-11-03", "GBP", "94.00");
    const outgoing = row("exchange-pair", "EXCHANGE", "-101.00", "2026-11-02", "GBP", "99.00");
    const incoming = row("exchange-pair", "EXCHANGE", "118.00", "2026-11-02", "EUR", "118.00");
    for (const leg of [outgoing, incoming]) {
      leg[12] = "-1.00";
      leg[13] = "GBP";
      leg[15] = "1.18";
    }
    outgoing[9] = "-100.00";
    outgoing[10] = "EUR";
    outgoing[11] = "118.00";
    incoming[10] = "GBP";
    incoming[11] = "-100.00";
    const { companyId, transactions, input, fileHash } = await setup([fee, incoming, outgoing]);
    const transaction = transactions.find((item) => item.transactionId === "account-fee");
    if (!transaction) throw new Error("Missing synthetic fee.");
    expect(transaction).toMatchObject({
      reviewable: true,
      amount: { currency: "GBP", minorUnits: "-500" },
      fee: { currency: "GBP", minorUnits: "0" },
    });
    const period = { from: "2026-11-01", to: "2026-11-30" };
    expect(await expenses.loadExpenseReport(user, companyId, period)).toEqual({
      approved: [],
      pendingCount: 1,
    });
    const wallets = await statements.listWallets(user, companyId);
    const confirmation = { ...reviewed(transaction), expenseDescription: "Monthly account fee" };
    await expect(
      expenses.recordExpense(user, companyId, { ...confirmation, evidenceHash: "stale" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(expenses.recordExpense(outsider, companyId, confirmation)).rejects.toMatchObject({
      code: "not-found",
    });
    const [approved, retry] = await Promise.all([
      expenses.recordExpense(user, companyId, confirmation),
      expenses.recordExpense(user, companyId, confirmation),
    ]);
    expect(retry).toEqual(approved);
    expect(await expenses.loadExpenseReport(user, companyId, period)).toEqual({
      approved: [
        {
          transactionId: transaction.id,
          description: "Synthetic expense",
          expenseDescription: "Monthly account fee",
          date: "2026-11-03",
          category: "software",
          categoryName: "Software",
          amount: { currency: "GBP", minorUnits: "500" },
        },
      ],
      pendingCount: 0,
    });
    await statements.confirm(user, companyId, input, fileHash);
    expect(await statements.listWallets(user, companyId)).toEqual(wallets);
    expect(await statements.listTransactions(user, companyId)).toEqual(
      transactions.map((item) =>
        item.id === transaction.id
          ? {
              ...item,
              reviewable: false,
              expenseCategory: "software",
              expenseCategoryName: "Software",
              expenseApprovalGeneration: 1,
              expenseCategoryRevision: 0,
              expenseCategoryHistory: [],
              expenseDescription: "Monthly account fee",
            }
          : item,
      ),
    );
    const saved = await database.query(
      "SELECT approved_by, evidence_hash, minor_units FROM statement_expense WHERE company_id = $1",
      [companyId],
    );
    expect(saved.rows).toEqual([
      { approved_by: user, evidence_hash: transaction.evidenceHash, minor_units: "500" },
    ]);
  });

  it("records a supplier transfer, standalone fee and card payment with one exact batch confirmation", async () => {
    const { companyId, transactions } = await setup([
      row("supplier", "TRANSFER", "-20.00", "2026-11-04", "GBP", "75.00"),
      row("fee", "FEE", "-5.00", "2026-11-03", "GBP", "95.00"),
      row("card", "CARD_PAYMENT", "-10.50", "2026-11-02", "GBP", "100.00"),
    ]);
    const confirmation = {
      approvalId: randomUUID(),
      transactions: transactions.map(({ id, evidenceHash }) => ({
        transactionId: id,
        evidenceHash,
      })),
      category: "software",
      categoryName: "Software",
    };
    await expenses.recordExpenses(user, companyId, confirmation);
    await expenses.recordExpenses(user, companyId, confirmation);
    expect(
      await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }),
    ).toMatchObject({
      approved: [
        { amount: { currency: "GBP", minorUnits: "2000" } },
        { amount: { currency: "GBP", minorUnits: "500" } },
        { amount: { currency: "GBP", minorUnits: "1050" } },
      ],
      pendingCount: 0,
    });
    const saved = await database.query(
      "SELECT count(*)::integer AS total FROM statement_expense_batch_approval WHERE company_id = $1",
      [companyId],
    );
    expect(saved.rows).toEqual([{ total: 1 }]);
  });

  it("stores a reviewed expense description separately from the bank statement and returns it in reports", async () => {
    const { companyId, first, input, fileHash } = await setup();
    const reviewedInput = {
      ...reviewed(first),
      expenseDescription: "  Hosting for the company website  ",
    };
    const expense = await expenses.recordExpense(user, companyId, reviewedInput);
    expect(expense).toMatchObject({
      description: "Synthetic expense",
      expenseDescription: "Hosting for the company website",
    });
    expect(
      await expenses.recordExpense(user, companyId, {
        ...reviewedInput,
        expenseDescription: "Hosting for the company website",
      }),
    ).toEqual(expense);
    await expect(
      expenses.recordExpense(user, companyId, {
        ...reviewedInput,
        expenseDescription: "Another purpose",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(expenses.recordExpense(user, companyId, reviewed(first))).rejects.toMatchObject({
      code: "conflict",
    });
    await statements.confirm(user, companyId, input, fileHash);
    expect((await statements.listTransactions(user, companyId))[0]).toMatchObject({
      description: "Synthetic expense",
      expenseDescription: "Hosting for the company website",
      evidenceHash: first.evidenceHash,
    });
    expect(
      (await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }))
        .approved,
    ).toMatchObject([
      { description: "Synthetic expense", expenseDescription: "Hosting for the company website" },
    ]);
    const audit = await database.query(
      "SELECT description,expense_description FROM statement_expense WHERE transaction_id=$1",
      [first.id],
    );
    expect(audit.rows).toEqual([
      { description: "Synthetic expense", expense_description: "Hosting for the company website" },
    ]);
  });

  it("normalises blank descriptions and omitted descriptions to the same approval", async () => {
    const { companyId, first } = await setup();
    const expense = await expenses.recordExpense(user, companyId, {
      ...reviewed(first),
      expenseDescription: "  \n  ",
    });
    expect(expense).not.toHaveProperty("expenseDescription");
    expect(await expenses.recordExpense(user, companyId, reviewed(first))).toEqual(expense);
    expect((await statements.listTransactions(user, companyId))[0]?.expenseDescription).toBeNull();
  });

  it("validates optional description type and length before approval", async () => {
    const { companyId, first } = await setup();
    await expect(
      expenses.recordExpense(user, companyId, {
        ...reviewed(first),
        expenseDescription: "x".repeat(1001),
      }),
    ).rejects.toMatchObject({ code: "validation" });
    const invalid = { ...reviewed(first), expenseDescription: "Valid text" };
    Reflect.set(invalid, "expenseDescription", 123);
    await expect(expenses.recordExpense(user, companyId, invalid)).rejects.toMatchObject({
      code: "validation",
    });
    expect(
      (await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }))
        .pendingCount,
    ).toBe(1);
    expect(
      await expenses.recordExpense(user, companyId, {
        ...reviewed(first),
        expenseDescription: "x".repeat(1000),
      }),
    ).toMatchObject({ expenseDescription: "x".repeat(1000) });
  });

  it("serialises concurrent approval retries and rejects a different approved category", async () => {
    const { companyId, first } = await setup();
    const results = await Promise.all([
      expenses.recordExpense(user, companyId, reviewed(first)),
      expenses.recordExpense(user, companyId, reviewed(first)),
    ]);
    expect(results[0]).toEqual(results[1]);
    await expect(
      expenses.recordExpense(user, companyId, reviewed(first, "office")),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("rejects stale reviewed evidence without recording an expense", async () => {
    const { companyId, first } = await setup();
    await expect(
      expenses.recordExpense(user, companyId, { ...reviewed(first), evidenceHash: "old-evidence" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }),
    ).toEqual({ approved: [], pendingCount: 1 });
  });

  it("checks membership and company ownership for approval and reporting", async () => {
    const { companyId, first } = await setup();
    const otherCompany = (
      await companyStore(database).createCompany(user, "Another expense company")
    ).id;
    await expect(expenses.recordExpense(user, otherCompany, reviewed(first))).rejects.toMatchObject(
      { code: "not-found" },
    );
    await expect(
      expenses.recordExpense(outsider, companyId, reviewed(first)),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      expenses.loadExpenseReport(outsider, companyId, { from: "2026-11-01", to: "2026-11-30" }),
    ).rejects.toMatchObject({ code: "not-found" });
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      companyId,
      user,
    ]);
    await expect(expenses.recordExpense(user, companyId, reviewed(first))).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("excludes refunds, zero payments, exchanges and top-ups from expense approval", async () => {
    const { companyId, transactions } = await setup([
      row("refund", "CARD_PAYMENT", "10.00", "2026-11-03", "GBP", "89.00"),
      row("zero", "CARD_PAYMENT", "0.00", "2026-11-03", "GBP", "79.00"),
      row("exchange", "EXCHANGE", "-10.50", "2026-11-03", "GBP", "79.00"),
      row("outgoing-topup", "TOPUP", "-10.50", "2026-11-03", "GBP", "89.50"),
      row("topup", "TOPUP"),
    ]);
    expect(transactions.every((transaction) => !transaction.reviewable)).toBe(true);
    for (const transaction of transactions)
      await expect(
        expenses.recordExpense(user, companyId, reviewed(transaction)),
      ).rejects.toMatchObject({ code: "validation" });
    expect(
      await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }),
    ).toEqual({ approved: [], pendingCount: 0 });
  });

  it("rejects unsupported categories and preserves exact large expense amounts", async () => {
    const { companyId, first } = await setup([
      row("large", "CARD_PAYMENT", "-9007199254740993.01"),
    ]);
    await expect(
      expenses.recordExpense(user, companyId, reviewed(first, "invalid")),
    ).rejects.toMatchObject({ code: "validation" });
    expect(
      (await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }))
        .pendingCount,
    ).toBe(1);
    expect(await expenses.recordExpense(user, companyId, reviewed(first))).toMatchObject({
      amount: { currency: "GBP", minorUnits: "900719925474099301" },
    });
  });

  it("rejects category IDs belonging to another company even when their presented name matches", async () => {
    const { companyId, first } = await setup();
    const otherCompany = (
      await companyStore(database).createCompany(user, "Other category company")
    ).id;
    await database.query(
      "INSERT INTO company_expense_category (company_id, id, name, description, group_key, archived) VALUES ($1, 'other-company-category', 'Software', '', 'operating', false)",
      [otherCompany],
    );
    await expect(
      expenses.recordExpense(
        user,
        companyId,
        reviewed(first, "other-company-category", "Software"),
      ),
    ).rejects.toMatchObject({ code: "validation" });
    expect(
      (await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }))
        .approved,
    ).toEqual([]);
  });

  it("requires the current active category name for a new approval", async () => {
    const { companyId, first } = await setup();
    await database.query(
      "UPDATE company_expense_category SET name = 'Subscriptions' WHERE company_id = $1 AND id = 'software'",
      [companyId],
    );
    await expect(expenses.recordExpense(user, companyId, reviewed(first))).rejects.toMatchObject({
      code: "conflict",
    });
    await database.query(
      "UPDATE company_expense_category SET archived = true WHERE company_id = $1 AND id = 'software'",
      [companyId],
    );
    await expect(
      expenses.recordExpense(user, companyId, reviewed(first, "software", "Subscriptions")),
    ).rejects.toMatchObject({ code: "validation" });
    await database.query(
      "UPDATE company_expense_category SET archived = false WHERE company_id = $1 AND id = 'software'",
      [companyId],
    );
    expect(
      await expenses.recordExpense(user, companyId, reviewed(first, "software", "Subscriptions")),
    ).toMatchObject({ category: "software", categoryName: "Subscriptions" });
  });

  it("keeps recorded expenses visible with their current category name and accepts original retries after rename and archive", async () => {
    const { companyId, first } = await setup();
    const original = reviewed(first);
    await expenses.recordExpense(user, companyId, original);
    await database.query(
      "UPDATE company_expense_category SET name = 'Subscriptions', archived = true WHERE company_id = $1 AND id = 'software'",
      [companyId],
    );
    expect(await expenses.recordExpense(user, companyId, original)).toMatchObject({
      category: "software",
      categoryName: "Subscriptions",
    });
    expect(
      (await expenses.loadExpenseReport(user, companyId, { from: "2026-11-01", to: "2026-11-30" }))
        .approved,
    ).toMatchObject([
      { transactionId: first.id, category: "software", categoryName: "Subscriptions" },
    ]);
    expect((await statements.listTransactions(user, companyId))[0]).toMatchObject({
      expenseCategory: "software",
      expenseCategoryName: "Subscriptions",
      reviewable: false,
    });
    expect(
      (
        await database.query(
          "SELECT count(*)::integer AS total FROM statement_expense WHERE company_id = $1",
          [companyId],
        )
      ).rows,
    ).toEqual([{ total: 1 }]);
  });

  it("reports approved expenses and pending cards within inclusive month boundaries and currencies", async () => {
    const { companyId, transactions } = await setup([
      row("december", "CARD_PAYMENT", "-3.00", "2026-12-01", "GBP", "82.50"),
      row("nov-last", "CARD_PAYMENT", "-20.00", "2026-11-30", "EUR"),
      row("nov-pending", "CARD_PAYMENT", "-10.50", "2026-11-03", "GBP", "85.50"),
      row("nov-first", "CARD_PAYMENT", "-4.00", "2026-11-01", "GBP", "96.00"),
      row("october", "CARD_PAYMENT", "-5.00", "2026-10-31"),
    ]);
    const toApprove = transactions.filter(
      (transaction) => transaction.transactionId !== "nov-pending",
    );
    for (const transaction of toApprove)
      await expenses.recordExpense(user, companyId, reviewed(transaction));
    const report = await expenses.loadExpenseReport(user, companyId, {
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(report.pendingCount).toBe(1);
    expect(report.approved).toMatchObject([
      { date: "2026-11-30", amount: { currency: "EUR", minorUnits: "2000" } },
      { date: "2026-11-01", amount: { currency: "GBP", minorUnits: "400" } },
    ]);
    expect(
      await expenses.loadExpenseReport(user, companyId, { from: "2027-01-01", to: "2027-01-31" }),
    ).toEqual({ approved: [], pendingCount: 0 });
    await expect(
      expenses.loadExpenseReport(user, companyId, { from: "2026-02-29", to: "2026-11-30" }),
    ).rejects.toMatchObject({ code: "validation" });
  });
});
