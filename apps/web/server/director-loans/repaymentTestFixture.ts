import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll } from "vitest";
import type { RecordDirectorLoanRepaymentInput } from "../../lib/loan-repayments";
import { migrate } from "../../scripts/migrate.mjs";
import { companyStore } from "../company-store";
import { categoryStore } from "../categories/store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { directorLoanStore } from "./store";

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const profile = { countryCode: "GB", businessType: "uk-ltd" } as const;
export const money = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });

export function repaymentTestFixture() {
  const schema = `loan_repayment_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const loans = directorLoanStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const user = randomUUID();
  const other = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    for (const id of [user, other, outsider])
      await database.query(
        'INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Synthetic lender\',$2,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
        [id, `${id}@example.test`],
      );
  });
  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  async function company(confirmed = true) {
    const companyId = (
      await companyStore(database).createCompany(
        user,
        "Loan company",
        confirmed ? profile : undefined,
      )
    ).id;
    await database.query(
      "INSERT INTO company_member(company_id,user_id,role) VALUES($1,$2,'owner')",
      [companyId, other],
    );
    await database.query(
      "INSERT INTO company_party(id,company_id,kind,display_name,linked_user_id) VALUES($1,$2,'director','Synthetic lender',$3)",
      [randomUUID(), companyId, other],
    );
    return companyId;
  }
  async function partyId(companyId: string, actor = user): Promise<string> {
    const res = await database.query<{ id: string }>(
      "SELECT id FROM company_party WHERE company_id=$1 AND linked_user_id=$2",
      [companyId, actor],
    );
    const id = res.rows[0]?.id;
    if (!id) throw new Error("Synthetic party unavailable.");
    return id;
  }
  async function payment(
    companyId: string,
    amount = "-30.00",
    date = "2026-11-10",
    currency = "GBP",
    type = "CARD_PAYMENT",
  ) {
    const csv = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      `${date},${randomUUID()},${type},COMPLETED,Synthetic loan payment,,${currency} wallet,${currency},${amount},${amount},${currency},${amount},0.00,${currency},${amount},`,
    ].join("\n");
    const preview = await statements.preview(user, companyId, csv);
    await statements.confirm(user, companyId, csv, preview.fileHash);
    const row = (await statements.listTransactions(user, companyId)).find(
      (row) => row.transactionId === preview.rows[0]?.transactionId,
    );
    if (!row) throw new Error("Synthetic payment unavailable.");
    return { transactionId: row.id, evidenceHash: row.evidenceHash };
  }
  async function advance(
    companyId: string,
    amount = "100.00",
    date = "2026-11-01",
    lender = user,
    currency = "GBP",
  ) {
    const receipt = await payment(companyId, amount, date, currency, "TOPUP");
    await loans.recordDirectorLoan(lender, companyId, { ...receipt, approvalId: randomUUID() });
    return receipt;
  }
  async function setup() {
    const companyId = await company();
    await advance(companyId);
    const transaction = await payment(companyId);
    const preview = await loans.previewDirectorLoanRepayment(user, companyId, transaction);
    const input: RecordDirectorLoanRepaymentInput = {
      ...transaction,
      expectedBefore: preview.before,
      partyId: preview.partyId,
      previewToken: preview.previewToken,
    };
    return { companyId, input };
  }
  async function saved(companyId: string) {
    return (
      await database.query("SELECT * FROM director_loan_repayment WHERE company_id=$1", [companyId])
    ).rows;
  }
  async function expenseInput(
    companyId: string,
    transaction: { transactionId: string; evidenceHash: string; expectedBefore?: unknown },
  ) {
    const categories = await categoryStore(database).loadCategories(user, companyId);
    const category = categories.items[0];
    if (!category) throw new Error("Synthetic expense category unavailable.");
    return {
      approvalId: randomUUID(),
      transactionId: transaction.transactionId,
      evidenceHash: transaction.evidenceHash,
      category: category.id,
      categoryName: category.name,
    };
  }

  return {
    database,
    loans,
    statements,
    expenses,
    user,
    other,
    outsider,
    company,
    partyId,
    payment,
    advance,
    setup,
    saved,
    expenseInput,
  };
}
