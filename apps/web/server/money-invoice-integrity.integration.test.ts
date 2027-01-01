import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { BillingCustomer, BillingParty, InvoiceTerms } from "@ambial/core/invoices";
import type { Currency } from "@ambial/core/money";
import { ukVatRates } from "@ambial/countries/gb";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toInvoiceLineTax } from "../lib/vat";
import { migrate } from "../scripts/migrate.mjs";
import { balanceSheetStore } from "./balance-sheet/store";
import { categoryStore } from "./categories/store";
import { companyStore } from "./company-store";
import { statementStore } from "./imports/statement-store";
import { invoiceStore } from "./invoice-store";
import { openingBalanceStore } from "./opening-balances/store";
import { paymentStore } from "./payments/store";
import { personalExpenseStore } from "./personal-expenses/store";
import { reportingStore } from "./reporting/store";
import { vatReturnStore } from "./vat-return/store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const ukSeller: BillingParty = {
  name: "Multi Currency Studio Ltd",
  email: "billing@example.test",
  addressLine1: "10 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
};

function makeBuyer(id: string, name: string, extras?: Partial<BillingCustomer>): BillingCustomer {
  return {
    id,
    name,
    email: `${id}@client.test`,
    addressLine1: "100 Main Road",
    addressLine2: "",
    city: "Amsterdam",
    postalCode: "1015 AA",
    country: "Netherlands",
    ...extras,
  };
}

function invoiceTerms(
  currency: Currency,
  rate: string,
  buyer: BillingCustomer,
  issueDate = "2026-04-15",
): InvoiceTerms {
  return {
    customer: buyer.name,
    buyer,
    seller: ukSeller,
    description: `${currency} advisory`,
    amount: rate,
    currency,
    issueDate,
    dueDate: "2026-04-30",
    sections: [
      {
        id: "s1",
        title: "Advisory",
        lines: [
          {
            id: "l1",
            description: `${currency} advisory`,
            quantity: "1",
            unit: "project",
            rate,
          },
        ],
      },
    ],
  };
}

function revolutCsv(
  rows: Array<{
    date: string;
    id: string;
    type: string;
    description: string;
    currency: string;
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
        `"Main ${r.currency}"`,
        r.currency,
        r.amount,
        r.amount,
        r.currency,
        r.amount,
        "0.00",
        r.currency,
        r.balance,
        "",
      ].join(","),
    ),
  ].join("\n");
}

describe.skipIf(!databaseUrl)("Money & invoice integrity across 0/2/3-decimal currencies", () => {
  const schema = `money_int_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const companies = companyStore(database);
  const invoices = invoiceStore(database);
  const reporting = reportingStore(database, async () => []);
  const balanceSheets = balanceSheetStore(database, async () => []);
  const payments = paymentStore(database);
  const statements = statementStore(database);
  const openings = openingBalanceStore(database);
  const personal = personalExpenseStore(database);
  const categories = categoryStore(database);

  const owner = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [owner, "Owner", "money-owner@example.test"],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it("persists and aggregates 0-decimal JPY and 3-decimal KWD invoices and credit notes with exact minor units", async () => {
    const company = await companies.createCompany(owner, "Global Precision Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const tokyoBuyer = makeBuyer("buyer-jp", "Tokyo Client KK");
    const kuwaitBuyer = makeBuyer("buyer-kw", "Kuwait Client WLL");

    // 1. JPY 10,000 invoice (0 decimals -> 10,000 minor units, NOT 1,000,000).
    const jpyDraft = await invoices.createDraft(
      owner,
      company.id,
      invoiceTerms("JPY", "10000", tokyoBuyer, "2026-04-10"),
    );
    const jpyIssued = await invoices.issue(
      owner,
      company.id,
      jpyDraft.id,
      jpyDraft.version,
      jpyDraft.invoice,
    );

    const jpyRow = await database.query<{
      currency: string;
      gross_minor_units: string;
      net_minor_units: string;
      tax_minor_units: string;
    }>(
      "SELECT currency, gross_minor_units::text, net_minor_units::text, tax_minor_units::text FROM invoice WHERE id = $1",
      [jpyIssued.id],
    );
    expect(jpyRow.rows[0]).toEqual({
      currency: "JPY",
      gross_minor_units: "10000",
      net_minor_units: "10000",
      tax_minor_units: "0",
    });

    // 2. KWD 12.345 invoice (3 decimals -> 12,345 minor units, NOT 1,235).
    const kwdDraft = await invoices.createDraft(
      owner,
      company.id,
      invoiceTerms("KWD", "12.345", kuwaitBuyer, "2026-04-12"),
    );
    const kwdIssued = await invoices.issue(
      owner,
      company.id,
      kwdDraft.id,
      kwdDraft.version,
      kwdDraft.invoice,
    );

    const kwdRow = await database.query<{
      currency: string;
      gross_minor_units: string;
      net_minor_units: string;
      tax_minor_units: string;
    }>(
      "SELECT currency, gross_minor_units::text, net_minor_units::text, tax_minor_units::text FROM invoice WHERE id = $1",
      [kwdIssued.id],
    );
    expect(kwdRow.rows[0]).toEqual({
      currency: "KWD",
      gross_minor_units: "12345",
      net_minor_units: "12345",
      tax_minor_units: "0",
    });

    // Check issuedSales, monthlySales (overview), and P&L before credit notes.
    const period = { from: "2026-04-01", to: "2026-04-30" };
    const sales = await invoices.issuedSales(owner, company.id, period);
    expect(sales).toEqual([
      { currency: "JPY", minorUnits: "10000" },
      { currency: "KWD", minorUnits: "12345" },
    ]);

    const overview = await reporting.loadReportOverview(owner, company.id, period);
    expect(overview.performance.find((p) => p.currency === "JPY")?.income.minorUnits).toBe("10000");
    expect(overview.performance.find((p) => p.currency === "KWD")?.income.minorUnits).toBe("12345");
    expect(
      overview.monthly.find((m) => m.month === "2026-04" && m.currency === "JPY")?.income
        .minorUnits,
    ).toBe("10000");
    expect(
      overview.monthly.find((m) => m.month === "2026-04" && m.currency === "KWD")?.income
        .minorUnits,
    ).toBe("12345");

    const pnl = await reporting.loadProfitAndLoss(owner, company.id, period);
    expect(pnl.issuedInvoices.find((i) => i.id === jpyIssued.id)?.amount).toEqual({
      currency: "JPY",
      minorUnits: "10000",
    });
    expect(pnl.issuedInvoices.find((i) => i.id === kwdIssued.id)?.amount).toEqual({
      currency: "KWD",
      minorUnits: "12345",
    });

    // 3. Credit both invoices in full -> exact zero net effect in every projection.
    await invoices.issueCreditNote(owner, company.id, jpyIssued.id, jpyIssued.version, {
      issueDate: "2026-04-20",
      reason: "Full JPY reversal",
    });
    await invoices.issueCreditNote(owner, company.id, kwdIssued.id, kwdIssued.version, {
      issueDate: "2026-04-20",
      reason: "Full KWD reversal",
    });

    const salesAfterCredit = await invoices.issuedSales(owner, company.id, period);
    expect(salesAfterCredit).toEqual([
      { currency: "JPY", minorUnits: "0" },
      { currency: "KWD", minorUnits: "0" },
    ]);
    const overviewAfterCredit = await reporting.loadReportOverview(owner, company.id, period);
    expect(
      overviewAfterCredit.performance.find((p) => p.currency === "JPY")?.income.minorUnits,
    ).toBe("0");
    // 4. Values exceeding signed 64-bit bigint max (9223372036854775807) work cleanly on BOTH
    //    invoice AND invoice_credit_note (exact arbitrary-precision numeric minor units).
    const hugeKwdDraft = await invoices.createDraft(
      owner,
      company.id,
      invoiceTerms("KWD", "9223372036854775.808", kuwaitBuyer, "2026-04-22"),
    );
    const hugeKwdIssued = await invoices.issue(
      owner,
      company.id,
      hugeKwdDraft.id,
      hugeKwdDraft.version,
      hugeKwdDraft.invoice,
    );
    const hugeCredit = await invoices.issueCreditNote(
      owner,
      company.id,
      hugeKwdIssued.id,
      hugeKwdIssued.version,
      { issueDate: "2026-04-25", reason: "Full reversal above INT64_MAX" },
    );
    expect(hugeCredit.creditNote?.number).toBeTruthy();

    const salesAfterHuge = await invoices.issuedSales(owner, company.id, period);
    expect(salesAfterHuge).toEqual([
      { currency: "JPY", minorUnits: "0" },
      { currency: "KWD", minorUnits: "0" },
    ]);

    // 5. Cross-currency draft save updates structured currency + minor-unit columns atomically.
    const switchDraft = await invoices.createDraft(
      owner,
      company.id,
      invoiceTerms("GBP", "100.00", tokyoBuyer, "2026-04-26"),
    );
    const switchedToJpy = await invoices.saveDraft(
      owner,
      company.id,
      switchDraft.id,
      switchDraft.version,
      invoiceTerms("JPY", "15000", tokyoBuyer, "2026-04-26"),
    );
    const switchedRow = await database.query<{
      currency: string;
      gross_minor_units: string;
      net_minor_units: string;
    }>(
      "SELECT currency, gross_minor_units::text, net_minor_units::text FROM invoice WHERE id = $1",
      [switchedToJpy.id],
    );
    expect(switchedRow.rows[0]).toEqual({
      currency: "JPY",
      gross_minor_units: "15000",
      net_minor_units: "15000",
    });

    // 6. Non-finite (NaN / Infinity) and fractional minor units are rejected at DB CHECK level.
    await expect(
      database.query("UPDATE invoice SET gross_minor_units = 'NaN'::numeric WHERE id = $1", [
        switchedToJpy.id,
      ]),
    ).rejects.toThrow(/check/i);
    await expect(
      database.query("UPDATE invoice SET gross_minor_units = 'Infinity'::numeric WHERE id = $1", [
        switchedToJpy.id,
      ]),
    ).rejects.toThrow(/check/i);
    await expect(
      database.query("UPDATE invoice SET gross_minor_units = 100.5 WHERE id = $1", [
        switchedToJpy.id,
      ]),
    ).rejects.toThrow(/check/i);
  });

  it("preserves buyer VAT and company numbers and separates same-name customers by stable buyer ID on the balance sheet", async () => {
    const company = await companies.createCompany(owner, "Counterparty Isolation Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });

    // Two distinct customers sharing the exact same display name.
    const smithA = await invoices.saveCustomer(
      owner,
      company.id,
      makeBuyer("buyer-smith-a", "Smith Consulting", {
        vatNumber: " NL123456789B01 ",
        companyNumber: " 12345678 ",
      }),
    );
    expect(smithA.vatNumber).toBe("NL123456789B01");
    expect(smithA.companyNumber).toBe("12345678");

    const smithB = await invoices.saveCustomer(
      owner,
      company.id,
      makeBuyer("buyer-smith-b", "Smith Consulting", {
        vatNumber: "DE999999999",
      }),
    );
    const defaults = await invoices.loadEditorDefaults(owner, company.id);
    expect(defaults.customers.find((c) => c.id === "buyer-smith-a")?.vatNumber).toBe(
      "NL123456789B01",
    );
    expect(defaults.customers.find((c) => c.id === "buyer-smith-b")?.vatNumber).toBe("DE999999999");

    // Invoice A (£100) to Smith A, paid in full, then credited -> Smith A has £100 customer credit.
    const draftA = await invoices.createDraft(
      owner,
      company.id,
      invoiceTerms("GBP", "100.00", smithA, "2026-04-05"),
    );
    const issuedA = await invoices.issue(
      owner,
      company.id,
      draftA.id,
      draftA.version,
      draftA.invoice,
    );

    const csv = revolutCsv([
      {
        date: "2026-04-06",
        id: "smith-a-pay",
        type: "TOPUP",
        description: "SMITH CONSULTING",
        currency: "GBP",
        amount: "100.00",
        balance: "100.00",
      },
    ]);
    const preview = await statements.preview(owner, company.id, csv);
    await statements.confirm(owner, company.id, csv, preview.fileHash);
    const tx = (await statements.listTransactions(owner, company.id))[0];
    if (!tx) throw new Error("Expected payment transaction");
    await payments.matchPayment(owner, company.id, {
      approvalId: randomUUID(),
      transactionId: tx.id,
      evidenceHash: tx.evidenceHash,
      invoiceId: issuedA.id,
      invoiceVersion: issuedA.version,
    });
    await invoices.issueCreditNote(owner, company.id, issuedA.id, issuedA.version, {
      issueDate: "2026-04-10",
      reason: "Overpaid credit for Smith A",
    });

    // Invoice B (£100) to Smith B (unpaid) -> Smith B owes £100 receivable.
    const draftB = await invoices.createDraft(
      owner,
      company.id,
      invoiceTerms("GBP", "100.00", smithB, "2026-04-12"),
    );
    await invoices.issue(owner, company.id, draftB.id, draftB.version, draftB.invoice);

    // Balance sheet MUST keep Smith A's £100 credit separate from Smith B's £100 receivable!
    const bs = await balanceSheets.loadBalanceSheet(owner, company.id, "2026-04-30");
    expect(bs.issues).toEqual([]);
    expect(bs.lines.find((l) => l.account === "receivables")?.amount.minorUnits).toBe("10000");
    expect(bs.lines.find((l) => l.account === "customer-credits")?.amount.minorUnits).toBe("10000");
  });

  it("widens DB currency constraints for native records and backfills legacy pre-0037 invoices accurately", async () => {
    const company = await companies.createCompany(owner, "Native Currencies Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const cat = (await categories.loadCategories(owner, company.id)).items.find((c) => !c.archived);
    if (!cat) throw new Error("Expected default category");

    // Opening balance and personal expense accept JPY & KWD natively; invalid currency code rejected.
    const jpyOpening = await openings.saveOpeningBalance(owner, company.id, {
      accountKind: "director-loan",
      currency: "JPY",
      amount: "25000",
      asOfDate: "2026-01-01",
      operationId: randomUUID(),
    });
    expect(jpyOpening.amount).toEqual({ currency: "JPY", minorUnits: "25000" });

    const kwdPersonal = await personal.recordPersonalExpense(owner, company.id, {
      approvalId: randomUUID(),
      supplier: "Kuwait Telecom",
      date: "2026-04-15",
      amount: { currency: "KWD", minorUnits: "12345" },
      category: cat.id,
      categoryName: cat.name,
      purpose: "Roaming data",
      receiptId: null,
    });
    expect(kwdPersonal.amount).toEqual({ currency: "KWD", minorUnits: "12345" });

    await expect(
      database.query("UPDATE company_opening_balance SET currency = 'bad' WHERE id = $1", [
        jpyOpening.id,
      ]),
    ).rejects.toThrow(/check/i);

    // Upgrade test from pre-0037 schema: legacy invoice without terms.currency + USD invoice.
    const upgradeSchema = `money_upgrade_${randomUUID().replaceAll("-", "")}`;
    const upgradeDb = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${upgradeSchema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${upgradeSchema}`);
      await upgradeDb.query(
        "CREATE TABLE ambial_migration(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      );
      const directory = new URL("../migrations/", import.meta.url);
      for (const name of (await readdir(directory))
        .filter((file) => file.endsWith(".sql") && file < "0037")
        .sort()) {
        const sql = await readFile(new URL(name, directory), "utf8");
        await upgradeDb.query(sql);
        await upgradeDb.query("INSERT INTO ambial_migration(name, checksum) VALUES ($1, $2)", [
          name,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }
      const u = randomUUID();
      await upgradeDb.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [u, "Legacy", "legacy-0037@example.test"],
      );
      const legacyCo = { id: randomUUID() };
      await upgradeDb.query(
        `INSERT INTO company (id, name, country_code, business_type, vat_registered, vat_effective_from)
         VALUES ($1, 'Legacy 0037 Ltd', 'GB', 'limited-company', true, '2026-01-01')`,
        [legacyCo.id],
      );
      await upgradeDb.query(
        "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
        [legacyCo.id, u],
      );

      const legacyInvoiceId = randomUUID();
      const usdInvoiceId = randomUUID();
      const legacyTaxedInvoiceId = randomUUID();
      const legacyCreditNoteId = randomUUID();
      const legacyCreditToken = randomBytes(32).toString("hex");
      const legacyTaxedTerms = {
        customer: "Old VAT Client",
        buyer: makeBuyer("buyer-old-vat", "Old VAT Client", {
          city: "London",
          postalCode: "SW1A 1AA",
          country: "United Kingdom",
        }),
        seller: ukSeller,
        description: "Legacy taxed work",
        amount: "120.00",
        netAmount: "100.00",
        taxAmount: "20.00",
        issueDate: "2026-03-01",
        dueDate: "2026-03-15",
        issuedAt: "2026-03-01T10:00:00.000Z",
        sections: [
          {
            id: "s1",
            title: "Services",
            lines: [
              {
                id: "l1",
                description: "Legacy taxed work",
                quantity: "1",
                unit: "item",
                rate: "100.00",
                tax: toInvoiceLineTax(ukVatRates.standard20),
              },
            ],
          },
        ],
      };
      await upgradeDb.query(
        `INSERT INTO invoice (id, company_id, terms) VALUES ($1, $2, $3), ($4, $2, $5)`,
        [
          legacyInvoiceId,
          legacyCo.id,
          JSON.stringify({
            customer: "Old Client",
            description: "Legacy work",
            amount: "120.00",
            netAmount: "100.00",
            taxAmount: "20.00",
            issueDate: "2026-03-01",
            dueDate: "2026-03-15",
          }),
          usdInvoiceId,
          JSON.stringify({
            customer: "US Client",
            description: "USD work",
            amount: "50.25",
            currency: "USD",
            issueDate: "2026-03-05",
            dueDate: "2026-03-20",
          }),
        ],
      );
      await upgradeDb.query(
        `INSERT INTO invoice (id, company_id, version, terms, number, share_token, issued_from_version, issued_by)
         VALUES ($1, $2, 2, $3, 'INV-001', $4, 1, $5)`,
        [
          legacyTaxedInvoiceId,
          legacyCo.id,
          JSON.stringify(legacyTaxedTerms),
          randomBytes(32).toString("hex"),
          u,
        ],
      );
      // Pre-0037 immutable credit note whose JSONB terms omitted `currency` (structured column has 'GBP').
      await upgradeDb.query(
        `INSERT INTO invoice_credit_note (
           id, company_id, invoice_id, number, share_token, issue_date, reason,
           currency, gross_minor_units, net_minor_units, tax_minor_units, terms, issued_by
         ) VALUES ($1,$2,$3,'CN-001',$4,'2026-03-10','Legacy VAT credit','GBP',12000,10000,2000,$5,$6)`,
        [
          legacyCreditNoteId,
          legacyCo.id,
          legacyTaxedInvoiceId,
          legacyCreditToken,
          JSON.stringify(legacyTaxedTerms),
          u,
        ],
      );

      await migrate(upgradeDb);

      const migrated = await upgradeDb.query<{
        id: string;
        currency: string;
        terms_currency: string;
        gross_minor_units: string;
        net_minor_units: string;
        tax_minor_units: string;
      }>(
        `SELECT id, currency, terms->>'currency' AS terms_currency,
                gross_minor_units::text, net_minor_units::text, tax_minor_units::text
         FROM invoice WHERE company_id = $1`,
        [legacyCo.id],
      );
      expect(migrated.rows.find((r) => r.id === legacyInvoiceId)).toEqual({
        id: legacyInvoiceId,
        currency: "GBP",
        terms_currency: "GBP",
        gross_minor_units: "12000",
        net_minor_units: "10000",
        tax_minor_units: "2000",
      });
      expect(migrated.rows.find((r) => r.id === usdInvoiceId)).toEqual({
        id: usdInvoiceId,
        currency: "USD",
        terms_currency: "USD",
        gross_minor_units: "5025",
        net_minor_units: "5025",
        tax_minor_units: "0",
      });

      // Legacy immutable credit note (missing terms.currency) still loads cleanly on public route & VAT return!
      const publicCn = await invoiceStore(upgradeDb).getPublicCreditNote(legacyCreditToken);
      expect(publicCn?.number).toBe("CN-001");
      expect(publicCn?.invoice.currency).toBe("GBP");

      const vatRet = await vatReturnStore(upgradeDb, async () => []).loadUkVatReturn(
        u,
        legacyCo.id,
        { from: "2026-03-01", to: "2026-03-31" },
      );
      // £20 output VAT on INV-001 offset cleanly by -£20 on CN-001 -> £0.00 net VAT due.
      expect(vatRet.boxes.box1VatDueSales.minorUnits).toBe("0");
      expect(vatRet.boxes.box5NetVatDue.minorUnits).toBe("0");
    } finally {
      await upgradeDb.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${upgradeSchema} CASCADE`);
    }
  });
});
