import { randomUUID } from "node:crypto";
import { ukVatRates } from "@ambial/countries/gb";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toInvoiceLineTax } from "../lib/vat";
import { migrate } from "../scripts/migrate.mjs";
import { categoryStore } from "./categories/store";
import { companyCapabilitiesStore } from "./company-capabilities";
import { companyStore } from "./company-store";
import { directorLoanStore } from "./director-loans/store";
import { expenseStore } from "./expenses/store";
import { statementStore } from "./imports/statement-store";
import { invoiceStore } from "./invoice-store";
import { openingBalanceStore } from "./opening-balances/store";
import { personalExpenseStore } from "./personal-expenses/store";
import { vatReturnStore } from "./vat-return/store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const ukSeller = {
  name: "Capability Test Ltd",
  email: "billing@example.test",
  addressLine1: "1 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
};

const ukBuyer = {
  id: "buyer-1",
  name: "Client Co",
  email: "ap@client.test",
  addressLine1: "2 Market Road",
  addressLine2: "",
  city: "Manchester",
  postalCode: "M1 1AE",
  country: "United Kingdom",
};

function revolutCsv(
  rows: Array<{
    date: string;
    id: string;
    type: string;
    description: string;
    amount: string;
    balance: string;
  }>,
) {
  const header = [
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
  ].join(",");
  return [
    header,
    ...rows.map((r) =>
      [
        r.date,
        r.id,
        r.type,
        "COMPLETED",
        `"${r.description}"`,
        "",
        '"Main GBP"',
        "GBP",
        r.amount,
        r.amount,
        "GBP",
        r.amount,
        "0.00",
        "GBP",
        r.balance,
        "",
      ].join(","),
    ),
  ].join("\n");
}

function taxedInvoiceTerms(issueDate: string, description: string) {
  return {
    customer: ukBuyer.name,
    buyer: ukBuyer,
    seller: ukSeller,
    description,
    amount: "0.00",
    currency: "GBP" as const,
    issueDate,
    dueDate: issueDate,
    sections: [
      {
        id: "s1",
        title: "Services",
        lines: [
          {
            id: "l1",
            description,
            quantity: "1",
            unit: "item",
            rate: "100.00",
            tax: toInvoiceLineTax(ukVatRates.standard20),
          },
        ],
      },
    ],
  };
}

describe.skipIf(!databaseUrl)("Company capabilities, report access, and VAT enforcement", () => {
  const schema = `cap_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const companies = companyStore(database);
  const capabilities = companyCapabilitiesStore(database);
  const settings = categoryStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const personal = personalExpenseStore(database);
  const invoices = invoiceStore(database);
  const loans = directorLoanStore(database);
  const openings = openingBalanceStore(database);
  const vatReturns = vatReturnStore(database, async () => []);

  const owner = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [owner, "Owner", "cap-owner@example.test", outsider, "Outsider", "cap-outsider@example.test"],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it("gates VAT return and director loan reports across Ltd, Sole Trader, unconfirmed profiles, and non-members", async () => {
    const ltd = await companies.createCompany(owner, "UK Ltd Co", {
      countryCode: "GB",
      businessType: "limited-company",
    });
    const soleTrader = await companies.createCompany(owner, "UK Sole Trader", {
      countryCode: "GB",
      businessType: "sole-trader",
    });
    const unconfirmed = await companies.createCompany(owner, "Unconfirmed Co");

    // Unregistered Ltd has hidden VAT return (404) and active Director loans.
    const ltdCaps = await capabilities.loadCapabilities(owner, ltd.id);
    expect(ltdCaps?.vat.report).toEqual({ status: "hidden", reason: "not-enabled" });
    expect(ltdCaps?.directorLoans.report).toEqual({ status: "active" });
    await expect(
      vatReturns.loadUkVatReturn(owner, ltd.id, { from: "2026-04-01", to: "2026-06-30" }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(loans.loadDirectorLoanReport(owner, ltd.id, "2026-06-30")).resolves.toEqual({
      totals: [],
      entries: [],
    });

    // Sole Trader hides both VAT return (unregistered) and Director loans (not supported).
    const stCaps = await capabilities.loadCapabilities(owner, soleTrader.id);
    expect(stCaps?.directorLoans.report).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    expect(stCaps?.vat.report).toEqual({ status: "hidden", reason: "not-enabled" });
    await expect(
      loans.loadDirectorLoanReport(owner, soleTrader.id, "2026-06-30"),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      vatReturns.loadUkVatReturn(owner, soleTrader.id, { from: "2026-04-01", to: "2026-06-30" }),
    ).rejects.toMatchObject({ code: "not-found" });

    // Unconfirmed company without history hides both reports.
    const unconfirmedCaps = await capabilities.loadCapabilities(owner, unconfirmed.id);
    expect(unconfirmedCaps?.directorLoans.report).toEqual({
      status: "hidden",
      reason: "profile-unconfirmed",
    });
    await expect(
      loans.loadDirectorLoanReport(owner, unconfirmed.id, "2026-06-30"),
    ).rejects.toMatchObject({ code: "not-found" });

    // Non-member receives null capabilities and not-found on reports.
    expect(await capabilities.loadCapabilities(outsider, ltd.id)).toBeNull();
    await expect(
      loans.loadDirectorLoanReport(outsider, ltd.id, "2026-06-30"),
    ).rejects.toMatchObject({ code: "not-found" });

    // Persisted owner membership resolves role = "owner" with permitted write actions.
    expect(ltdCaps?.role).toBe("owner");
    expect(stCaps?.role).toBe("owner");
    expect(stCaps?.ownerEquity.create).toEqual({ status: "allowed" });
  });

  it("enforces VAT registration and effectiveFrom on expenses, personal expenses, bulk batches, and invoice issue while preserving historical VAT return and idempotent retries", async () => {
    const company = await companies.createCompany(owner, "VAT Policy Ltd", {
      countryCode: "GB",
      businessType: "limited-company",
    });
    const cats = (await settings.loadCategories(owner, company.id)).items.filter(
      (c) => !c.archived,
    );
    const cat = cats[0];
    if (!cat) throw new Error("Expected default category");

    const csv = revolutCsv([
      {
        date: "2026-04-15",
        id: "vat-tx-after",
        type: "CARD_PAYMENT",
        description: "HOSTING APRIL",
        amount: "-120.00",
        balance: "880.00",
      },
      {
        date: "2026-03-15",
        id: "vat-tx-before",
        type: "CARD_PAYMENT",
        description: "HOSTING MARCH",
        amount: "-60.00",
        balance: "1000.00",
      },
    ]);
    const preview = await statements.preview(owner, company.id, csv);
    await statements.confirm(owner, company.id, csv, preview.fileHash);
    const txs = await statements.listTransactions(owner, company.id);
    const txBefore = txs.find((t) => t.transactionId === "vat-tx-before");
    const txAfter = txs.find((t) => t.transactionId === "vat-tx-after");
    if (!txBefore || !txAfter) throw new Error("Expected imported transactions");

    // 1. Unregistered company cannot record VAT on manual expense, personal expense, or invoice draft.
    await expect(
      expenses.recordExpense(owner, company.id, {
        transactionId: txAfter.id,
        evidenceHash: txAfter.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      personal.recordPersonalExpense(owner, company.id, {
        approvalId: randomUUID(),
        supplier: "Software Vendor",
        date: "2026-04-15",
        amount: { currency: "GBP", minorUnits: "2400" },
        category: cat.id,
        categoryName: cat.name,
        purpose: "Licence",
        receiptId: null,
        vatRateId: ukVatRates.standard20.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      invoices.createDraft(owner, company.id, taxedInvoiceTerms("2026-04-15", "Unregistered sale")),
    ).rejects.toMatchObject({ code: "validation" });

    // 2. Register VAT from 2026-04-01: pre-registration dates are still rejected (including mixed-date bulk batches).
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    });

    await expect(
      expenses.recordExpense(owner, company.id, {
        transactionId: txBefore.id,
        evidenceHash: txBefore.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      expenses.recordExpenses(owner, company.id, {
        approvalId: randomUUID(),
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
        transactions: [
          { transactionId: txBefore.id, evidenceHash: txBefore.evidenceHash },
          { transactionId: txAfter.id, evidenceHash: txAfter.evidenceHash },
        ],
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      personal.recordPersonalExpense(owner, company.id, {
        approvalId: randomUUID(),
        supplier: "Pre-VAT Supplier",
        date: "2026-03-20",
        amount: { currency: "GBP", minorUnits: "1200" },
        category: cat.id,
        categoryName: cat.name,
        purpose: "Early spend",
        receiptId: null,
        vatRateId: ukVatRates.standard20.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      invoices.createDraft(owner, company.id, taxedInvoiceTerms("2026-03-20", "Pre-VAT sale")),
    ).rejects.toMatchObject({ code: "validation" });

    // 3. Create two taxed drafts on 2026-04-15: issue one, leave the other unissued.
    const draftToIssue = await invoices.createDraft(
      owner,
      company.id,
      taxedInvoiceTerms("2026-04-15", "Issued VAT sale"),
    );
    const draftLeftUnissued = await invoices.createDraft(
      owner,
      company.id,
      taxedInvoiceTerms("2026-04-16", "Unissued VAT draft"),
    );

    // Unissued drafts alone do NOT create booked VAT history once VAT is disabled.
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: false, effectiveFrom: null },
    });
    const capsOnlyDrafts = await capabilities.loadCapabilities(owner, company.id);
    expect(capsOnlyDrafts?.vat.report).toEqual({ status: "hidden", reason: "not-enabled" });

    // Issuing a taxed draft after VAT registration was disabled must be rejected!
    await expect(
      invoices.issue(
        owner,
        company.id,
        draftLeftUnissued.id,
        draftLeftUnissued.version,
        draftLeftUnissued.invoice,
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Re-enable VAT, issue draftToIssue, then disable VAT again:
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    });
    const issued = await invoices.issue(
      owner,
      company.id,
      draftToIssue.id,
      draftToIssue.version,
      draftToIssue.invoice,
    );
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: false, effectiveFrom: null },
    });

    // Idempotent retry of ALREADY-issued taxed invoice succeeds even after VAT deregistration!
    const retried = await invoices.issue(
      owner,
      company.id,
      draftToIssue.id,
      draftToIssue.version,
      draftToIssue.invoice,
    );
    expect(retried.number).toBe(issued.number);

    // Booked VAT invoice moves VAT return into read-only historical access (still loadable!).
    const historicalCaps = await capabilities.loadCapabilities(owner, company.id);
    expect(historicalCaps?.vat.record).toEqual({ status: "hidden", reason: "not-enabled" });
    expect(historicalCaps?.vat.report).toEqual({ status: "historical", reason: "not-enabled" });
    const historicalReturn = await vatReturns.loadUkVatReturn(owner, company.id, {
      from: "2026-04-01",
      to: "2026-06-30",
    });
    expect(historicalReturn.boxes.box1VatDueSales.minorUnits).toBe("2000");
  });

  it("preserves historical director loan report access for fully repaid loans and opening balances on unconfirmed profiles", async () => {
    const company = await companies.createCompany(owner, "Legacy Loan Ltd", {
      countryCode: "GB",
      businessType: "limited-company",
    });
    await openings.saveOpeningBalance(owner, company.id, {
      accountKind: "director-loan",
      currency: "GBP",
      amount: "500.00",
      asOfDate: "2026-01-01",
    });

    // Simulate a legacy company whose business profile is unconfirmed while historical director loan opening exists.
    await database.query(
      "UPDATE company SET country_code = NULL, business_type = NULL WHERE id = $1",
      [company.id],
    );

    const caps = await capabilities.loadCapabilities(owner, company.id);
    expect(caps?.directorLoans.create).toEqual({
      status: "disabled",
      reason: "profile-unconfirmed",
    });
    expect(caps?.directorLoans.report).toEqual({
      status: "historical",
      reason: "profile-unconfirmed",
    });

    const report = await loans.loadDirectorLoanReport(owner, company.id, "2026-06-30");
    expect(report.totals[0]?.owed.minorUnits).toBe("50000");
  });
});
