import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_STATEMENT_BYTES } from "../../lib/statement-import";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { statementStore } from "./statement-store";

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
const payment = [
  "2026-11-03",
  "payment-one",
  "CARD_PAYMENT",
  "COMPLETED",
  "Synthetic hosting",
  "",
  "GBP wallet",
  "GBP",
  "-10.50",
  "-10.00",
  "USD",
  "-12.00",
  "-0.50",
  "GBP",
  "89.50",
  "1.200000",
];
function csv(rows: string[][]) {
  return [headers, ...rows]
    .map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(","))
    .join("\n");
}
function transaction(id: string, balance = "89.50") {
  return payment.map((value, index) => (index === 1 ? id : index === 14 ? balance : value));
}

describe.skipIf(!databaseUrl)("Persistent statement imports", () => {
  const schema = `statement_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const store = statementStore(database);
  const user = randomUUID();
  const outsider = randomUUID();
  let companyId: string;
  let otherCompanyId: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $2, $5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [
        user,
        "Synthetic founder",
        "statement-first@example.test",
        outsider,
        "statement-other@example.test",
      ],
    );
    const companies = companyStore(database);
    companyId = (await companies.createCompany(user, "First statement company")).id;
    otherCompanyId = (await companies.createCompany(user, "Second statement company")).id;
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("previews without writing, imports exact amounts and leaves another company empty", async () => {
    const input = csv([payment]);
    const preview = await store.preview(user, companyId, input);
    expect(preview).toMatchObject({ newCount: 1, duplicateCount: 0 });
    expect(preview.rows[0]).toMatchObject({
      amount: { currency: "GBP", minorUnits: "-1050" },
      originalAmount: { currency: "USD", minorUnits: "-1200" },
      fee: { minorUnits: "-50" },
    });
    expect(await store.listTransactions(user, companyId)).toEqual([]);
    expect(await store.confirm(user, companyId, input, preview.fileHash)).toEqual({
      importedCount: 1,
      duplicateCount: 0,
    });
    expect(await store.listTransactions(user, companyId)).toMatchObject([
      {
        transactionId: "payment-one",
        provider: "revolut",
        amount: { minorUnits: "-1050" },
        reference: "",
      },
    ]);
    expect(await store.listTransactions(user, otherCompanyId)).toEqual([]);
    expect(await store.listWallets(user, companyId)).toEqual([
      {
        walletId: expect.any(String),
        provider: "revolut",
        account: "GBP wallet",
        currency: "GBP",
        rowCount: 1,
        earliestDate: "2026-11-03",
        latestDate: "2026-11-03",
        latestBalance: { currency: "GBP", minorUnits: "8950" },
        sources: [{ provider: "revolut", account: "GBP wallet" }],
      },
    ]);
  });

  it("handles repeated and overlapping imports independent of row position", async () => {
    const input = csv([transaction("payment-two", "79.00"), payment, payment]);
    const preview = await store.preview(user, companyId, input);
    expect(preview).toMatchObject({ newCount: 1, duplicateCount: 2 });
    expect(await store.confirm(user, companyId, input, preview.fileHash)).toEqual({
      importedCount: 1,
      duplicateCount: 2,
    });
    expect(await store.confirm(user, companyId, input, preview.fileHash)).toEqual({
      importedCount: 0,
      duplicateCount: 3,
    });
    expect(await store.preview(user, companyId, csv([payment]))).toMatchObject({
      newCount: 0,
      duplicateCount: 1,
    });
  });

  it("serialises concurrent overlapping imports and retains legitimate same-amount payments", async () => {
    const first = csv([transaction("payment-three", "79.00"), transaction("shared-payment")]);
    const second = csv([transaction("shared-payment"), transaction("payment-four", "100.00")]);
    const [firstPreview, secondPreview] = await Promise.all([
      store.preview(user, companyId, first),
      store.preview(user, companyId, second),
    ]);
    const results = await Promise.all([
      store.confirm(user, companyId, first, firstPreview.fileHash),
      store.confirm(user, companyId, second, secondPreview.fileHash),
    ]);
    expect(results.reduce((sum, result) => sum + result.importedCount, 0)).toBe(3);
    expect(results.reduce((sum, result) => sum + result.duplicateCount, 0)).toBe(1);
    expect(
      (await store.listTransactions(user, companyId)).filter(
        (row) => row.transactionId === "shared-payment",
      ),
    ).toHaveLength(1);
  });

  it("retains both exchange legs sharing one provider ID and the fee without subtracting it", async () => {
    const debit = [
      "2026-11-04",
      "exchange-one",
      "EXCHANGE",
      "COMPLETED",
      "Synthetic exchange",
      "",
      "EUR wallet",
      "EUR",
      "-100.00",
      "-100.00",
      "GBP",
      "83.00",
      "-1.00",
      "GBP",
      "20.00",
      "0.830000",
    ];
    const credit = [
      "2026-11-04",
      "exchange-one",
      "EXCHANGE",
      "COMPLETED",
      "Synthetic exchange",
      "",
      "GBP wallet",
      "GBP",
      "82.00",
      "83.00",
      "EUR",
      "-100.00",
      "-1.00",
      "GBP",
      "171.50",
      "0.830000",
    ];
    const input = csv([debit, credit]);
    const preview = await store.preview(user, companyId, input);
    expect(await store.confirm(user, companyId, input, preview.fileHash)).toEqual({
      importedCount: 2,
      duplicateCount: 0,
    });
    const legs = (await store.listTransactions(user, companyId)).filter(
      (row) => row.transactionId === "exchange-one",
    );
    expect(legs.map((row) => row.amount.minorUnits)).toEqual(["-10000", "8200"]);
    expect(legs.map((row) => row.fee.minorUnits)).toEqual(["-100", "-100"]);
  });

  it("rejects changed evidence and rolls back an import containing a new row and a conflict", async () => {
    const changed = payment.map((value, index) => (index === 8 ? "-11.00" : value));
    const input = csv([transaction("must-not-be-imported", "79.00"), changed]);
    await expect(store.preview(user, companyId, input)).rejects.toMatchObject({ code: "conflict" });
    const clean = csv([transaction("must-not-be-imported")]);
    const preview = await store.preview(user, companyId, clean);
    await expect(store.confirm(user, companyId, input, preview.fileHash)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      (await store.listTransactions(user, companyId)).some(
        (row) => row.transactionId === "must-not-be-imported",
      ),
    ).toBe(false);
    const conflictedHash = createHash("sha256").update(input).digest("hex");
    await expect(store.confirm(user, companyId, input, conflictedHash)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      (await store.listTransactions(user, companyId)).some(
        (row) => row.transactionId === "must-not-be-imported",
      ),
    ).toBe(false);
  });

  it("scopes the same provider transaction ID to each company", async () => {
    const input = csv([payment]);
    const preview = await store.preview(user, otherCompanyId, input);
    expect(preview.newCount).toBe(1);
    expect(await store.confirm(user, otherCompanyId, input, preview.fileHash)).toEqual({
      importedCount: 1,
      duplicateCount: 0,
    });
    expect(await store.listTransactions(user, otherCompanyId)).toHaveLength(1);
  });

  it("rejects conflicting duplicate rows within one file before any transaction is saved", async () => {
    const original = transaction("internal-conflict");
    const changed = original.map((value, index) => (index === 12 ? "-1.00" : value));
    await expect(store.preview(user, companyId, csv([original, changed]))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      (await store.listTransactions(user, companyId)).some(
        (row) => row.transactionId === "internal-conflict",
      ),
    ).toBe(false);
  });

  it("rejects inconsistent wallet balances in preview and confirmation without saving rows", async () => {
    const input = csv([
      transaction("unreconciled-newer", "79.01"),
      transaction("unreconciled-older"),
    ]);
    const expected = {
      code: "validation",
      message:
        "Row 2: Balance does not reconcile with row 3 and Total amount for GBP wallet (GBP). Check the statement before importing.",
    };
    await expect(store.preview(user, companyId, input)).rejects.toMatchObject(expected);
    await expect(
      store.confirm(user, companyId, input, createHash("sha256").update(input).digest("hex")),
    ).rejects.toMatchObject(expected);
    expect(
      (await store.listTransactions(user, companyId)).filter((row) =>
        row.transactionId.startsWith("unreconciled-"),
      ),
    ).toEqual([]);
  });

  it("rechecks company membership on preview, confirmation and reads", async () => {
    const input = csv([payment]);
    const preview = await store.preview(user, otherCompanyId, input);
    await expect(store.preview(outsider, companyId, input)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.confirm(outsider, companyId, input, preview.fileHash)).rejects.toMatchObject(
      { code: "not-found" },
    );
    await expect(store.listTransactions(outsider, companyId)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(store.listWallets(outsider, companyId)).rejects.toMatchObject({
      code: "not-found",
    });
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      otherCompanyId,
      user,
    ]);
    await expect(
      store.confirm(user, otherCompanyId, input, preview.fileHash),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("projects the newest same-day balance in source order and marks independent-file ties unknown", async () => {
    const projectionCompany = (
      await companyStore(database).createCompany(user, "Projection company")
    ).id;
    function row(id: string, date: string, balance: string) {
      return transaction(id).map((value, index) =>
        index === 0 ? date : index === 14 ? balance : value,
      );
    }
    const input = csv([
      row("latest", "2026-11-04", "90.00"),
      row("older-same-day", "2026-11-04", "100.50"),
      row("earliest", "2026-11-01", "111.00"),
    ]);
    const preview = await store.preview(user, projectionCompany, input);
    await store.confirm(user, projectionCompany, input, preview.fileHash);
    expect(await store.listWallets(user, projectionCompany)).toEqual([
      {
        walletId: expect.any(String),
        provider: "revolut",
        account: "GBP wallet",
        currency: "GBP",
        rowCount: 3,
        earliestDate: "2026-11-01",
        latestDate: "2026-11-04",
        latestBalance: { currency: "GBP", minorUnits: "9000" },
        sources: [{ provider: "revolut", account: "GBP wallet" }],
      },
    ]);
    const earlierInput = csv([row("older-file", "2026-11-02", "105.00")]);
    await store.confirm(
      user,
      projectionCompany,
      earlierInput,
      (await store.preview(user, projectionCompany, earlierInput)).fileHash,
    );
    expect((await store.listWallets(user, projectionCompany))[0]?.latestBalance).toEqual({
      currency: "GBP",
      minorUnits: "9000",
    });
    const tiedInput = csv([row("independent-latest", "2026-11-04", "80.00")]);
    await store.confirm(
      user,
      projectionCompany,
      tiedInput,
      (await store.preview(user, projectionCompany, tiedInput)).fileHash,
    );
    expect((await store.listWallets(user, projectionCompany))[0]?.latestBalance).toBeNull();
  });

  it("groups recent activity by file and commit with five scoped entries", async () => {
    const activityCompany = (await companyStore(database).createCompany(user, "Activity company"))
      .id;
    expect(await store.listRecentImports(user, activityCompany)).toEqual([]);
    for (let index = 0; index < 6; index += 1) {
      const input = csv([
        transaction(`activity-${index}-one`, "79.00"),
        transaction(`activity-${index}-two`),
      ]);
      await store.confirm(
        user,
        activityCompany,
        input,
        (await store.preview(user, activityCompany, input)).fileHash,
      );
    }
    const imports = await store.listRecentImports(user, activityCompany);
    expect(imports).toHaveLength(5);
    expect(imports.map((entry) => entry.rowCount)).toEqual([2, 2, 2, 2, 2]);
    expect(imports.map((entry) => entry.importedAt)).toEqual(
      imports
        .map((entry) => entry.importedAt)
        .sort()
        .reverse(),
    );
    await expect(store.listRecentImports(outsider, activityCompany)).rejects.toMatchObject({
      code: "not-found",
    });
    expect(await store.listRecentImports(user, companyId)).not.toEqual(imports);
  });

  it("reports exact inclusive wallet-period movements and source boundary balances", async () => {
    const reportCompany = (await companyStore(database).createCompany(user, "Report company")).id;
    function row(id: string, date: string, currency: string, amount: string, balance: string) {
      return [
        date,
        id,
        "TOPUP",
        "COMPLETED",
        "Synthetic report transaction",
        "",
        `${currency} report wallet`,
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
    const input = csv([
      row("after", "2026-12-01", "GBP", "5.00", "125.00"),
      row("last-day-newest", "2026-11-30", "GBP", "-10.00", "120.00"),
      row("last-day-oldest", "2026-11-30", "GBP", "30.00", "130.00"),
      row("first-day-newest", "2026-11-01", "GBP", "-20.00", "100.00"),
      row("first-day-oldest", "2026-11-01", "GBP", "20.00", "120.00"),
      row("before", "2026-10-31", "GBP", "10.00", "100.00"),
      row("eur-first", "2026-11-02", "EUR", "200.00", "200.00"),
    ]);
    const preview = await store.preview(user, reportCompany, input);
    await store.confirm(user, reportCompany, input, preview.fileHash);
    await store.confirm(user, reportCompany, input, preview.fileHash);
    expect(
      await store.listStatementReport(user, reportCompany, "2026-11-01", "2026-11-30"),
    ).toEqual([
      {
        provider: "revolut",
        account: "EUR report wallet",
        currency: "EUR",
        firstDate: "2026-11-02",
        lastDate: "2026-11-02",
        rowCount: 1,
        moneyIn: { currency: "EUR", minorUnits: "20000" },
        moneyOut: { currency: "EUR", minorUnits: "0" },
        opening: { currency: "EUR", minorUnits: "0" },
        closing: { currency: "EUR", minorUnits: "20000" },
      },
      {
        provider: "revolut",
        account: "GBP report wallet",
        currency: "GBP",
        firstDate: "2026-11-01",
        lastDate: "2026-11-30",
        rowCount: 4,
        moneyIn: { currency: "GBP", minorUnits: "5000" },
        moneyOut: { currency: "GBP", minorUnits: "-3000" },
        opening: { currency: "GBP", minorUnits: "10000" },
        closing: { currency: "GBP", minorUnits: "12000" },
      },
    ]);
    expect(
      await store.listStatementReport(user, reportCompany, "2026-11-01", "2026-11-01"),
    ).toMatchObject([
      { rowCount: 2, opening: { minorUnits: "10000" }, closing: { minorUnits: "10000" } },
    ]);
    const tie = csv([row("first-day-other-file", "2026-11-01", "GBP", "1.00", "121.00")]);
    await store.confirm(
      user,
      reportCompany,
      tie,
      (await store.preview(user, reportCompany, tie)).fileHash,
    );
    expect(
      await store.listStatementReport(user, reportCompany, "2026-11-01", "2026-11-30"),
    ).toMatchObject([{}, { opening: null, closing: { minorUnits: "12000" } }]);
    expect(
      await store.listStatementReport(user, reportCompany, "2026-11-01", "2026-11-01"),
    ).toMatchObject([{ opening: null, closing: null }]);
    await expect(
      store.listStatementReport(outsider, reportCompany, "2026-11-01", "2026-11-30"),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(
      await store.listStatementReport(user, reportCompany, "2027-01-01", "2027-01-31"),
    ).toEqual([]);
    await expect(
      store.listStatementReport(user, reportCompany, "2026-02-29", "2026-11-30"),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      store.listStatementReport(user, reportCompany, "2026-11-30", "2026-11-01"),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("sums report money exactly beyond JavaScript number precision", async () => {
    const reportCompany = (await companyStore(database).createCompany(user, "Exact report company"))
      .id;
    function row(id: string, date: string, amount: string, balance: string) {
      return [
        date,
        id,
        "TOPUP",
        "COMPLETED",
        "Synthetic exact amount",
        "",
        "GBP exact wallet",
        "GBP",
        amount,
        amount,
        "GBP",
        amount,
        "0.00",
        "GBP",
        balance,
        "",
      ];
    }
    const input = csv([
      row("tiny", "2026-12-04", "0.01", "9007199254740993.02"),
      row("huge", "2026-12-03", "9007199254740993.01", "9007199254740993.01"),
    ]);
    await store.confirm(
      user,
      reportCompany,
      input,
      (await store.preview(user, reportCompany, input)).fileHash,
    );
    expect(
      await store.listStatementReport(user, reportCompany, "2026-12-03", "2026-12-04"),
    ).toMatchObject([
      {
        moneyIn: { currency: "GBP", minorUnits: "900719925474099302" },
        moneyOut: { minorUnits: "0" },
        opening: { minorUnits: "0" },
        closing: { minorUnits: "900719925474099302" },
      },
    ]);
  });

  it("rejects empty or oversized statements before saving", async () => {
    await expect(store.preview(user, companyId, csv([]))).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      store.preview(user, companyId, " ".repeat(MAX_STATEMENT_BYTES + 1)),
    ).rejects.toMatchObject({ code: "validation" });
  });
});
