import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CsvColumnMapping } from "../../../lib/statement-import";
import { migrate } from "../../../scripts/migrate.mjs";
import { balanceSheetStore } from "../../balance-sheet/store";
import { categoryStore } from "../../categories/store";
import { companyStore } from "../../company-store";
import { expenseStore } from "../../expenses/store";
import { invoiceStore } from "../../invoice-store";
import { openingBalanceStore } from "../../opening-balances/store";
import { paymentStore } from "../../payments/store";
import { statementStore } from "../statement-store";

vi.mock("server-only", () => ({}));

const connectionString = process.env.AMBIAL_TEST_DATABASE_URL;
const maybeDescribe = connectionString ? describe : describe.skip;

const starlingCsv = [
  "Date,Counter Party,Reference,Type,Amount (GBP),Balance (GBP)",
  "14/04/2026,Acme Client Ltd,INV-001,FASTER PAYMENT,1000.00,2000.00",
  "15/04/2026,Linear Software,,CARD,-50.00,1950.00",
].join("\n");

const monzoNoBalanceCsv = ["Date,Name,Amount", "16/04/2026,Cloudflare,-25.00"].join("\n");

maybeDescribe("Generic bank CSV import, classification and balance sheet", () => {
  const schema = `test_csv_${randomUUID().replace(/-/g, "")}`;
  const admin = new Pool({ connectionString });
  const database = new Pool({ connectionString, options: `-c search_path=${schema}` });
  const ownerId = `owner-${randomUUID()}`;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Owner', $2, true)`,
      [ownerId, `${ownerId}@example.com`],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("imports Starling-style CSV idempotently, reconciles expenses, invoices, opening balance and Balance Sheet", async () => {
    const companies = companyStore(database);
    const statements = statementStore(database);
    const expenses = expenseStore(database);
    const invoices = invoiceStore(database);
    const payments = paymentStore(database);
    const openings = openingBalanceStore(database);
    const sheets = balanceSheetStore(database, async () => []);

    const company = await companies.createCompany(ownerId, "Starling Studio Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });

    const mapping: CsvColumnMapping = {
      accountName: "Starling GBP",
      currency: "GBP",
      dateColumn: "Date",
      dateFormat: "auto",
      descriptionColumn: "Counter Party",
      referenceColumn: "Reference",
      amountMode: "signed",
      amountColumn: "Amount (GBP)",
      balanceColumn: "Balance (GBP)",
    };

    const preview = await statements.previewGenericCsv(ownerId, company.id, starlingCsv, mapping);
    expect(preview.newCount).toBe(2);
    expect(preview.duplicateCount).toBe(0);

    const first = await statements.confirmGenericCsv(
      ownerId,
      company.id,
      starlingCsv,
      mapping,
      preview.fileHash,
    );
    expect(first).toEqual({ importedCount: 2, duplicateCount: 0 });

    // Re-importing the same CSV skips all rows as duplicates
    const secondPreview = await statements.previewGenericCsv(
      ownerId,
      company.id,
      starlingCsv,
      mapping,
    );
    expect(secondPreview.newCount).toBe(0);
    expect(secondPreview.duplicateCount).toBe(2);

    const rows = await statements.listTransactions(ownerId, company.id);
    expect(rows.every((r) => r.provider === "csv")).toBe(true);
    const linear = rows.find((r) => r.description === "Linear Software");
    const acme = rows.find((r) => r.description === "Acme Client Ltd");
    if (!linear || !acme) throw new Error("Expected imported CSV rows");
    expect(linear.reviewable).toBe(true);
    expect(acme.paymentEligible).toBe(true);

    // Approve expense
    const categories = await categoryStore(database).loadCategories(ownerId, company.id);
    const subscriptions = categories.items.find((c) => c.id === "subscriptions");
    if (!subscriptions) throw new Error("Expected subscriptions category");
    await expenses.recordExpense(ownerId, company.id, {
      approvalId: randomUUID(),
      transactionId: linear.id,
      evidenceHash: linear.evidenceHash,
      category: subscriptions.id,
      categoryName: subscriptions.name,
    });

    // Issue and match customer invoice
    const seller = await invoices.saveSeller(ownerId, company.id, {
      name: "Starling Studio Ltd",
      addressLine1: "1 High St",
      addressLine2: "",
      city: "London",
      postalCode: "EC1A 1BB",
      country: "United Kingdom",
      email: "hello@starling-studio.example",
    });
    const buyer = await invoices.saveCustomer(ownerId, company.id, {
      id: "cust-acme",
      name: "Acme Client Ltd",
      addressLine1: "2 Park Ln",
      addressLine2: "",
      city: "London",
      postalCode: "W1K 1BE",
      country: "United Kingdom",
      email: "ap@acme.example",
    });
    const draft = await invoices.createDraft(ownerId, company.id, {
      customer: buyer.name,
      buyer,
      seller,
      description: "Consulting",
      amount: "1000.00",
      currency: "GBP",
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
    });
    const issued = await invoices.issue(
      ownerId,
      company.id,
      draft.id,
      draft.version,
      draft.invoice,
    );
    await payments.matchPayment(ownerId, company.id, {
      approvalId: randomUUID(),
      transactionId: acme.id,
      evidenceHash: acme.evidenceHash,
      invoiceId: issued.id,
      invoiceVersion: issued.version,
    });

    // Opening wallet balance (£1,000.00 implied before 2026-04-14) makes Balance Sheet 100% balanced!
    const openingData = await openings.loadOpeningBalances(ownerId, company.id);
    expect(openingData.wallets[0]?.impliedOpening).toEqual({
      currency: "GBP",
      minorUnits: "100000",
    });
    await openings.saveOpeningBalance(ownerId, company.id, {
      accountKind: "wallet",
      provider: "csv",
      account: "Starling GBP",
      currency: "GBP",
      amount: "1000.00",
      asOfDate: "2026-04-13",
      operationId: randomUUID(),
    });

    const sheet = await sheets.loadBalanceSheet(ownerId, company.id, "2026-04-15");
    expect(sheet.issues).toEqual([]);
    expect(sheet.lines.find((line) => line.account === "cash")?.amount).toEqual({
      currency: "GBP",
      minorUnits: "195000",
    });
  });

  it("handles CSV statements without a running balance column without fabricating a zero balance", async () => {
    const companies = companyStore(database);
    const statements = statementStore(database);
    const company = await companies.createCompany(ownerId, "Monzo Studio Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const mapping: CsvColumnMapping = {
      accountName: "Monzo GBP",
      currency: "GBP",
      dateColumn: "Date",
      dateFormat: "uk",
      descriptionColumn: "Name",
      amountMode: "signed",
      amountColumn: "Amount",
    };
    const preview = await statements.previewGenericCsv(
      ownerId,
      company.id,
      monzoNoBalanceCsv,
      mapping,
    );
    await statements.confirmGenericCsv(
      ownerId,
      company.id,
      monzoNoBalanceCsv,
      mapping,
      preview.fileHash,
    );

    const wallets = await statements.listWallets(ownerId, company.id);
    expect(wallets[0]?.latestBalance).toBeNull();

    const report = await statements.listStatementReport(
      ownerId,
      company.id,
      "2026-04-01",
      "2026-04-30",
    );
    expect(report[0]?.opening).toBeNull();
    expect(report[0]?.closing).toBeNull();
  });

  it("keeps Revolut and generic CSV wallets distinct when they share an account name and rejects outsider access", async () => {
    const outsiderId = `outsider-${randomUUID()}`;
    await database.query(
      `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Outsider', $2, true)`,
      [outsiderId, `${outsiderId}@example.com`],
    );
    const companies = companyStore(database);
    const statements = statementStore(database);
    const company = await companies.createCompany(ownerId, "Dual Wallet Ltd");

    const revCsv = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      "2026-04-15,rev-1,CARD_PAYMENT,COMPLETED,LINEAR,,Main,GBP,-50.00,-50.00,GBP,-50.00,0.00,GBP,950.00,",
    ].join("\n");
    await statements.confirm(
      ownerId,
      company.id,
      revCsv,
      createHash("sha256").update(revCsv).digest("hex"),
    );

    const mapping: CsvColumnMapping = {
      accountName: "Main",
      currency: "GBP",
      dateColumn: "Date",
      dateFormat: "uk",
      descriptionColumn: "Counter Party",
      referenceColumn: "Reference",
      amountMode: "signed",
      amountColumn: "Amount (GBP)",
      balanceColumn: "Balance (GBP)",
    };
    const prev = await statements.previewGenericCsv(ownerId, company.id, starlingCsv, mapping);
    await statements.confirmGenericCsv(ownerId, company.id, starlingCsv, mapping, prev.fileHash);

    // Outsider cannot inspect or preview generic CSV for this company
    await expect(statements.inspectCsv(outsiderId, company.id, starlingCsv)).rejects.toThrow();
    await expect(
      statements.previewGenericCsv(outsiderId, company.id, starlingCsv, mapping),
    ).rejects.toThrow();

    // Both "Main" GBP wallets stay separate with their exact latest balances
    const wallets = await statements.listWallets(ownerId, company.id);
    expect(wallets).toHaveLength(2);
    expect(wallets.find((w) => w.provider === "revolut")?.latestBalance?.minorUnits).toBe("95000");
    expect(wallets.find((w) => w.provider === "csv")?.latestBalance?.minorUnits).toBe("195000");
  });
});
