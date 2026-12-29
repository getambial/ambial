import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
const debit = [
  "2026-11-04",
  "synthetic-exchange",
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
  "0.83",
];
const credit = [
  "2026-11-04",
  "synthetic-exchange",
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
  "182.00",
  "0.83",
];
function csv(rows: string[][]) {
  return [headers, ...rows]
    .map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(","))
    .join("\n");
}

describe.skipIf(!databaseUrl)("Company-scoped exchange pairing", () => {
  const schema = `exchange_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const store = statementStore(database);
  const user = randomUUID();
  let companyId: string;
  let otherCompanyId: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Synthetic founder", "exchange-founder@example.test"],
    );
    const companies = companyStore(database);
    companyId = (await companies.createCompany(user, "Exchange company")).id;
    otherCompanyId = (await companies.createCompany(user, "Other exchange company")).id;
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  async function importRows(company: string, rows: string[][]) {
    const input = csv(rows);
    const preview = await store.preview(user, company, input);
    return store.confirm(user, company, input, preview.fileHash);
  }

  it("pairs legs across imports without pairing another company's matching source ID", async () => {
    await importRows(companyId, [debit]);
    const [pending] = await store.listTransactions(user, companyId);
    expect(pending?.exchange).toEqual({ status: "pending", counterpart: null });
    await importRows(otherCompanyId, [credit]);
    expect((await store.listTransactions(user, companyId))[0]?.exchange).toEqual({
      status: "pending",
      counterpart: null,
    });

    await importRows(companyId, [credit]);
    const rows = await store.listTransactions(user, companyId);
    const outgoing = rows.find((row) => row.amount.currency === "EUR");
    const incoming = rows.find((row) => row.amount.currency === "GBP");
    expect(outgoing?.exchange).toEqual({
      status: "paired",
      counterpart: {
        id: incoming?.id,
        account: "GBP wallet",
        amount: { currency: "GBP", minorUnits: "8200" },
      },
    });
    expect(incoming?.exchange).toEqual({
      status: "paired",
      counterpart: {
        id: outgoing?.id,
        account: "EUR wallet",
        amount: { currency: "EUR", minorUnits: "-10000" },
      },
    });
    expect(rows.every((row) => !row.reviewable && row.expenseAmount === null)).toBe(true);
    expect(rows.map((row) => row.fee.minorUnits)).toEqual(["-100", "-100"]);
    expect(await importRows(companyId, [debit, credit])).toEqual({
      importedCount: 0,
      duplicateCount: 2,
    });
    expect(await store.listTransactions(user, companyId)).toEqual(rows);
    expect((await store.listTransactions(user, otherCompanyId))[0]?.exchange?.status).toBe(
      "pending",
    );
    await expect(store.listTransactions(randomUUID(), companyId)).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("keeps shared IDs with incompatible source amounts unpaired", async () => {
    const company = (await companyStore(database).createCompany(user, "Unproven exchange company"))
      .id;
    await importRows(company, [
      debit,
      credit.map((value, index) => (index === 11 ? "-99.99" : value)),
    ]);
    expect((await store.listTransactions(user, company)).map((row) => row.exchange)).toEqual([
      { status: "pending", counterpart: null },
      { status: "pending", counterpart: null },
    ]);
  });
});
