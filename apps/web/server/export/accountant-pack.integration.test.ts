import { createHash, randomUUID } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { migrate } from "../../scripts/migrate.mjs";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { invoiceStore } from "../invoice-store";
import { receiptStore } from "../receipts/store";
import { type AccountantPackError, accountantPackStore } from "./accountant-pack";

const connectionString = process.env.AMBIAL_TEST_DATABASE_URL;
const maybeDescribe = connectionString ? describe : describe.skip;

const revolutCsv = [
  "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
  "2026-04-12,tx-2,TOPUP,COMPLETED,ACME CLIENT LTD,INV-0001,Main,GBP,1000.00,1000.00,GBP,1000.00,0.00,GBP,1950.00,",
  "2026-04-10,tx-1,CARD_PAYMENT,COMPLETED,LINEAR SOFTWARE,,Main,GBP,-50.00,-50.00,GBP,-50.00,0.00,GBP,950.00,",
].join("\n");

const samplePdf = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n", "utf8");

maybeDescribe("Accountant export ZIP pack", () => {
  const schema = `test_export_${randomUUID().replace(/-/g, "")}`;
  const admin = new Pool({ connectionString });
  const database = new Pool({ connectionString, options: `-c search_path=${schema}` });
  const ownerId = `owner-${randomUUID()}`;
  const outsiderId = `outsider-${randomUUID()}`;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Owner', $2, true), ($3, 'Outsider', $4, true)`,
      [ownerId, `${ownerId}@example.com`, outsiderId, `${outsiderId}@example.com`],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("bundles all period CSVs, manifest README and linked receipts while enforcing company membership", async () => {
    const companies = companyStore(database);
    const statements = statementStore(database);
    const expenses = expenseStore(database);
    const invoices = invoiceStore(database);
    const receipts = receiptStore(database);
    const exporter = accountantPackStore(database, async () => []);

    const company = await companies.createCompany(ownerId, "Northbridge Studio Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });

    const seller = await invoices.saveSeller(ownerId, company.id, {
      name: "Northbridge Studio Ltd",
      addressLine1: "10 High Street",
      addressLine2: "",
      city: "London",
      postalCode: "EC1A 1BB",
      country: "United Kingdom",
      email: "hello@northbridge.example",
      companyNumber: "12345678",
    });

    // Import statement & approve the card expense
    await statements.confirm(
      ownerId,
      company.id,
      revolutCsv,
      createHash("sha256").update(revolutCsv).digest("hex"),
    );
    const rows = await statements.listTransactions(ownerId, company.id);
    const linear = rows.find((row) => row.description === "LINEAR SOFTWARE");
    if (!linear) throw new Error("Expected LINEAR SOFTWARE row");

    const categories = await categoryStore(database).loadCategories(ownerId, company.id);
    const subscriptions = categories.items.find((item) => item.id === "subscriptions");
    if (!subscriptions) throw new Error("Expected subscriptions category");

    await expenses.recordExpense(ownerId, company.id, {
      approvalId: randomUUID(),
      transactionId: linear.id,
      evidenceHash: linear.evidenceHash,
      category: subscriptions.id,
      categoryName: subscriptions.name,
      expenseDescription: "Issue tracker",
    });

    // Upload a PDF receipt and link it to the Linear payment
    const file = new File([samplePdf], "linear-april.pdf", { type: "application/pdf" });
    const uploaded = await receipts.uploadReceipt(ownerId, company.id, file);
    await receipts.setReceiptLink(ownerId, company.id, uploaded.id, null, linear.id);

    // Issue an invoice in the period
    const buyer = await invoices.saveCustomer(ownerId, company.id, {
      id: "customer-acme",
      name: "Acme Client Ltd",
      addressLine1: "1 Park Lane",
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
      description: "Design retainer",
      amount: "1000.00",
      currency: "GBP",
      issueDate: "2026-04-05",
      dueDate: "2026-05-05",
    });
    await invoices.issue(ownerId, company.id, draft.id, draft.version, draft.invoice);

    // Outsider cannot export
    await expect(
      exporter.exportAccountantPack(outsiderId, company.id, {
        from: "2026-04-01",
        to: "2026-04-30",
      }),
    ).rejects.toMatchObject({ code: "not-found" } satisfies Partial<AccountantPackError>);

    // Owner gets complete ZIP
    const { fileName, bytes } = await exporter.exportAccountantPack(ownerId, company.id, {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect(fileName).toBe("ambial-northbridge-studio-ltd-2026-04-01-to-2026-04-30.zip");

    const archive = unzipSync(bytes);
    const names = Object.keys(archive).sort();
    expect(names).toEqual(
      expect.arrayContaining([
        "README.txt",
        "bank-statements.csv",
        "director-loans.csv",
        "expenses.csv",
        "invoices.csv",
        "profit-and-loss.csv",
        "transactions.csv",
      ]),
    );

    const receiptEntry = names.find((name) => name.startsWith("receipts/2026-04-10-"));
    if (!receiptEntry) throw new Error("Expected linked receipt entry in ZIP");
    const receiptBytes = archive[receiptEntry];
    if (!receiptBytes) throw new Error("Missing receipt bytes");
    expect(Buffer.from(receiptBytes).equals(samplePdf)).toBe(true);

    const readmeBytes = archive["README.txt"];
    if (!readmeBytes) throw new Error("Missing README.txt");
    const readme = strFromU8(readmeBytes);
    expect(readme).toContain("Company: Northbridge Studio Ltd");
    expect(readme).toContain("Registration number: 12345678");
    expect(readme).toContain("Period: 2026-04-01 to 2026-04-30");
    expect(readme).toContain("WARNING: 1 bank transaction(s) in this period are still marked");

    const expensesBytes = archive["expenses.csv"];
    if (!expensesBytes) throw new Error("Missing expenses.csv");
    const expensesCsv = strFromU8(expensesBytes);
    expect(expensesCsv).toContain("LINEAR SOFTWARE");
    expect(expensesCsv).toContain("50.00");
    expect(expensesCsv).toContain(receiptEntry);

    const invoicesBytes = archive["invoices.csv"];
    if (!invoicesBytes) throw new Error("Missing invoices.csv");
    const invoicesCsv = strFromU8(invoicesBytes);
    expect(invoicesCsv).toContain("Acme Client Ltd");
    expect(invoicesCsv).toContain("1000.00");

    const pnlBytes = archive["profit-and-loss.csv"];
    if (!pnlBytes) throw new Error("Missing profit-and-loss.csv");
    const pnlCsv = strFromU8(pnlBytes);
    expect(pnlCsv).toContain("1000.00");
    expect(pnlCsv).toContain("50.00");
    expect(pnlCsv).toContain("950.00");

    // Invalid date range is rejected cleanly
    await expect(
      exporter.exportAccountantPack(ownerId, company.id, {
        from: "2026-05-01",
        to: "2026-04-01",
      }),
    ).rejects.toMatchObject({ code: "validation" } satisfies Partial<AccountantPackError>);
  });

  it("includes balance-sheet.csv when reconciled and omits fake 0.00 balances for balanceMissing CSVs", async () => {
    const companies = companyStore(database);
    const statements = statementStore(database);
    const expenses = expenseStore(database);
    const exporter = accountantPackStore(database, async () => []);

    const co = await companies.createCompany(ownerId, "Clean Balance Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });

    // 1. Reconciled single-currency CSV with opening 0 -> balance-sheet.csv included!
    const balancedCsv = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      '2026-04-10,tx-b1,CARD_PAYMENT,COMPLETED,"=SUM(A1) VENDOR",,Main,GBP,-20.00,-20.00,GBP,-20.00,0.00,GBP,-20.00,',
    ].join("\n");
    await statements.confirm(
      ownerId,
      co.id,
      balancedCsv,
      createHash("sha256").update(balancedCsv).digest("hex"),
    );
    const [tx] = await statements.listTransactions(ownerId, co.id);
    if (!tx) throw new Error("Expected transaction");
    const cats = await categoryStore(database).loadCategories(ownerId, co.id);
    const office = cats.items.find((c) => c.id === "office");
    if (!office) throw new Error("Expected office category");
    await expenses.recordExpense(ownerId, co.id, {
      approvalId: randomUUID(),
      transactionId: tx.id,
      evidenceHash: tx.evidenceHash,
      category: office.id,
      categoryName: office.name,
    });

    const pack1 = await exporter.exportAccountantPack(ownerId, co.id, {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    const zip1 = unzipSync(pack1.bytes);
    expect(zip1["balance-sheet.csv"]).toBeDefined();
    const txBytes1 = zip1["transactions.csv"];
    if (!txBytes1) throw new Error("Missing transactions.csv");
    expect(strFromU8(txBytes1)).toContain(`"'=SUM(A1) VENDOR"`);

    // 2. Generic CSV without running balance column -> Wallet balance cell is empty "", NOT 0.00
    const noBalCo = await companies.createCompany(ownerId, "No Balance CSV Ltd");
    const genericCsv = "Date,Name,Amount\n15/04/2026,Cloudflare,-25.00\n";
    const mapping = {
      accountName: "Monzo GBP",
      currency: "GBP" as const,
      dateColumn: "Date",
      dateFormat: "uk" as const,
      descriptionColumn: "Name",
      amountMode: "signed" as const,
      amountColumn: "Amount",
    };
    const prev = await statements.previewGenericCsv(ownerId, noBalCo.id, genericCsv, mapping);
    await statements.confirmGenericCsv(ownerId, noBalCo.id, genericCsv, mapping, prev.fileHash);

    const pack2 = await exporter.exportAccountantPack(ownerId, noBalCo.id, {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    const txBytes2 = unzipSync(pack2.bytes)["transactions.csv"];
    if (!txBytes2) throw new Error("Missing transactions.csv");
    expect(strFromU8(txBytes2)).toContain(`"Cloudflare","GBP",-25.00,"","To review"`);
  });
});
