import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { InvoiceTerms } from "@ambial/core/invoices";
import { strFromU8, unzipSync } from "fflate";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { accountantPackStore } from "../export/accountant-pack";
import { statementStore } from "../imports/statement-store";
import { invoiceStore } from "../invoice-store";
import { periodLockStore } from "../period-locks/store";
import { ECB_HISTORY_URL } from "./fx/ecb";
import { ecbRateStore } from "./fx/store";
import { reportingValuation } from "./sterling-valuation";
import { reportingStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbLtd = { countryCode: "GB", businessType: "limited-company" } as const;
const gbSole = { countryCode: "GB", businessType: "sole-trader" } as const;

const HEADER =
  "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";

const seller = {
  name: "Euro Studio Ltd",
  email: "accounts@eurostudio.example",
  addressLine1: "10 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
};

const buyer = {
  id: "buyer-1",
  name: "Continental Client BV",
  email: "ap@client.example",
  addressLine1: "Keizersgracht 100",
  addressLine2: "",
  city: "Amsterdam",
  postalCode: "1015 AA",
  country: "Netherlands",
};

function eurInvoice(issueDate: string): InvoiceTerms {
  return {
    customer: buyer.name,
    buyer,
    seller,
    description: "Advisory services",
    amount: "0.00",
    currency: "EUR",
    issueDate,
    dueDate: issueDate,
    sections: [
      {
        id: "s1",
        title: "Services",
        lines: [
          {
            id: "l1",
            description: "Advisory services",
            quantity: "1",
            unit: "project",
            rate: "500.00",
          },
        ],
      },
    ],
  };
}

describe.skipIf(!databaseUrl)("Configurable reporting currency and financial year end", () => {
  const schema = `reporting_fye_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const companies = companyStore(database);
  const settings = categoryStore(database);
  const locks = periodLockStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const invoices = invoiceStore(database);
  const reports = reportingStore(database);
  const balanceSheets = balanceSheetStore(database);
  const packs = accountantPackStore(database);

  const user = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Founder", "fye-owner@example.test", outsider, "Outsider", "fye-other@example.test"],
    );
    // Seed exact ECB rates for 2026-03-10 (transaction date) and 2026-03-31 (period cutoff):
    // 1 EUR = 0.80 GBP, 1 EUR = 1.25 USD, 1 USD = 0.64 GBP.
    await database.query(
      `INSERT INTO ecb_reference_rate(rate_date, gbp_per_eur, gbp_per_usd, usd_per_eur, source_url)
       VALUES ('2026-03-10', '0.80', '0.64', '1.25', $1),
              ('2026-03-31', '0.80', '0.64', '1.25', $1)`,
      [ECB_HISTORY_URL],
    );
    await database.query(
      `INSERT INTO ecb_reference_rate_refresh(source_url, last_attempt_at, last_success_at, latest_date)
       VALUES ($1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, '2026-12-31')`,
      [ECB_HISTORY_URL],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("derives profile defaults, persists custom reporting currency and FYE, and enforces lock guards", async () => {
    const ltd = await companies.createCompany(user, "Default UK Ltd", gbLtd);
    expect(ltd.reportingCurrency).toBe("GBP");
    expect(ltd.financialYearEnd).toEqual({ month: 3, day: 31 });

    const sole = await companies.createCompany(user, "Default UK Sole Trader", gbSole);
    expect(sole.reportingCurrency).toBe("GBP");
    expect(sole.financialYearEnd).toEqual({ month: 4, day: 5 });

    const generic = await companies.createCompany(user, "Generic Co");
    expect(generic.reportingCurrency).toBe("GBP");
    expect(generic.financialYearEnd).toEqual({ month: 12, day: 31 });

    const custom = await companies.createCompany(user, "Custom Euro Ltd", gbLtd, {
      reportingCurrency: "EUR",
      financialYearEnd: { month: 6, day: 30 },
    });
    expect(await companies.getCompany(user, custom.id)).toMatchObject({
      reportingCurrency: "EUR",
      financialYearEnd: { month: 6, day: 30 },
    });

    // Validation rejects unsupported currency and impossible dates
    await expect(
      companies.createCompany(user, "Bad FYE", gbLtd, {
        financialYearEnd: { month: 2, day: 30 },
      }),
    ).rejects.toThrow();
    await expect(
      settings.saveCompanySettings(user, custom.id, {
        financialYearEnd: { month: 4, day: 31 },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      settings.saveCompanySettings(outsider, custom.id, { reportingCurrency: "USD" }),
    ).rejects.toMatchObject({ code: "not-found" });

    // Lock books up to 2026-03-31: changing reportingCurrency is blocked, same currency & FYE updates remain allowed
    await locks.updateLockDate(user, custom.id, { lockDate: "2026-03-31" });
    await expect(
      settings.saveCompanySettings(user, custom.id, { reportingCurrency: "USD" }),
    ).rejects.toMatchObject({ code: "conflict" });

    const unchangedCurrency = await settings.saveCompanySettings(user, custom.id, {
      reportingCurrency: "EUR",
      financialYearEnd: { month: 9, day: 30 },
    });
    expect(unchangedCurrency.reportingCurrency).toBe("EUR");
    expect(unchangedCurrency.financialYearEnd).toEqual({ month: 9, day: 30 });

    // Unlocking allows changing reportingCurrency again
    await locks.updateLockDate(user, custom.id, { lockDate: null, reason: "Change base currency" });
    await settings.saveCompanySettings(user, custom.id, { reportingCurrency: "USD" });
    expect((await companies.getCompany(user, custom.id))?.reportingCurrency).toBe("USD");
  });

  it("values multi-currency P&L, Balance Sheet cash and Accountant Pack in EUR and USD", async () => {
    const company = await companies.createCompany(user, "Euro Studio Ltd", gbLtd, {
      reportingCurrency: "EUR",
      financialYearEnd: { month: 3, day: 31 },
    });
    const cats = (await settings.loadCategories(user, company.id)).items.filter((c) => !c.archived);
    const cat = cats[0];
    if (!cat) throw new Error("Expected default category");

    // Seed 3 wallets (GBP, EUR, USD) on 2026-03-10
    // Balances: GBP £80.00 (= €100.00 / $125.00), EUR €200.00 (= $250.00), USD $125.00 (= €100.00)
    // Expenses: GBP £80.00 (= €100.00 / $125.00) + USD $125.00 (= €100.00 / $125.00)
    const csv = [
      HEADER,
      "2026-03-10,tx-usd-exp,CARD_PAYMENT,COMPLETED,US Cloud,,USD Wallet,USD,-125.00,-125.00,USD,-125.00,0.00,USD,125.00,",
      "2026-03-10,tx-eur-bal,TOPUP,COMPLETED,Client Deposit,,EUR Wallet,EUR,200.00,200.00,EUR,200.00,0.00,EUR,200.00,",
      "2026-03-10,tx-gbp-exp,CARD_PAYMENT,COMPLETED,UK Host,,GBP Wallet,GBP,-80.00,-80.00,GBP,-80.00,0.00,GBP,80.00,",
    ].join("\n");
    const preview = await statements.preview(user, company.id, csv);
    await statements.confirm(user, company.id, csv, preview.fileHash);

    const txs = await statements.listTransactions(user, company.id);
    const gbpTx = txs.find((t) => t.transactionId === "tx-gbp-exp");
    const usdTx = txs.find((t) => t.transactionId === "tx-usd-exp");
    if (!gbpTx || !usdTx) throw new Error("Expected seeded bank rows");

    await expenses.recordExpense(user, company.id, {
      transactionId: gbpTx.id,
      evidenceHash: gbpTx.evidenceHash,
      category: cat.id,
      categoryName: cat.name,
      expenseDescription: "UK hosting",
    });
    await expenses.recordExpense(user, company.id, {
      transactionId: usdTx.id,
      evidenceHash: usdTx.evidenceHash,
      category: cat.id,
      categoryName: cat.name,
      expenseDescription: "US cloud",
    });

    const draft = await invoices.createDraft(user, company.id, eurInvoice("2026-03-10"));
    await invoices.issue(user, company.id, draft.id, draft.version, draft.invoice);

    // 1) EUR reporting currency valuation
    const eurPnl = await reports.loadProfitAndLoss(user, company.id, {
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(eurPnl.valuation).toMatchObject({
      currency: "EUR",
      income: { currency: "EUR", minorUnits: "50000" },
      expenses: { currency: "EUR", minorUnits: "20000" },
      profit: { currency: "EUR", minorUnits: "30000" },
      missingCount: 0,
    });

    const eurBs = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(eurBs.cashValuation).toMatchObject({
      currency: "EUR",
      missingCount: 0,
      // €100 (GBP £80) + €200 (EUR €200) + €100 (USD $125) = €400.00
      total: { currency: "EUR", minorUnits: "40000" },
    });

    // 2) Switch reporting currency to USD and re-verify P&L, Balance Sheet cash, and Accountant Pack
    await settings.saveCompanySettings(user, company.id, { reportingCurrency: "USD" });

    const usdPnl = await reports.loadProfitAndLoss(user, company.id, {
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(usdPnl.valuation).toMatchObject({
      currency: "USD",
      // €500 * 1.25 = $625.00; £80 * (1.25 / 0.80 = 1.5625) + $125 = $250.00; profit = $375.00
      income: { currency: "USD", minorUnits: "62500" },
      expenses: { currency: "USD", minorUnits: "25000" },
      profit: { currency: "USD", minorUnits: "37500" },
      missingCount: 0,
    });

    const usdBs = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(usdBs.cashValuation).toMatchObject({
      currency: "USD",
      missingCount: 0,
      // $125 (GBP £80) + $250 (EUR €200) + $125 (USD $125) = $500.00
      total: { currency: "USD", minorUnits: "50000" },
    });

    const pack = await packs.exportAccountantPack(user, company.id, {
      from: "2026-03-01",
      to: "2026-03-31",
    });
    const unzipped = unzipSync(pack.bytes);
    const readme = strFromU8(unzipped["README.txt"] ?? new Uint8Array());
    const pnlCsv = strFromU8(unzipped["profit-and-loss.csv"] ?? new Uint8Array());
    const cashCsv = strFromU8(unzipped["cash-valuation.csv"] ?? new Uint8Array());

    expect(readme).toContain("Reporting currency: USD");
    expect(readme).toContain("Financial year end: 31 Mar");
    expect(readme).toContain("USD valuation");
    expect(pnlCsv).toContain('"USD valuation","USD","Profit / loss",375.00');
    expect(cashCsv).toContain('"Valued (USD)"');
    expect(cashCsv).toContain('"Total","USD","2026-03-31","","","",500.00,"total"');
  });

  it("derives EUR and USD rates even for legacy cached ECB rows missing usd_per_eur", async () => {
    await database.query(
      `INSERT INTO ecb_reference_rate(rate_date, gbp_per_eur, gbp_per_usd, usd_per_eur, source_url)
       VALUES ('2026-03-11', '0.80', '0.64', NULL, $1)`,
      [ECB_HISTORY_URL],
    );
    const fx = ecbRateStore(database);
    const eurRates = await fx.loadEcbRates("2026-03-11", "2026-03-11", "EUR");
    expect(eurRates).toEqual([
      {
        date: "2026-03-11",
        currency: "GBP",
        baseCurrency: "EUR",
        baseUnitsPerUnit: "1.25",
        sourceUrl: ECB_HISTORY_URL,
      },
      {
        date: "2026-03-11",
        currency: "USD",
        baseCurrency: "EUR",
        baseUnitsPerUnit: "0.8",
        sourceUrl: ECB_HISTORY_URL,
      },
    ]);
    const usdRates = await fx.loadEcbRates("2026-03-11", "2026-03-11", "USD");
    expect(usdRates).toEqual([
      {
        date: "2026-03-11",
        currency: "EUR",
        baseCurrency: "USD",
        baseUnitsPerUnit: "1.25",
        sourceUrl: ECB_HISTORY_URL,
      },
      {
        date: "2026-03-11",
        currency: "GBP",
        baseCurrency: "USD",
        baseUnitsPerUnit: "1.5625",
        sourceUrl: ECB_HISTORY_URL,
      },
    ]);
  });

  it("enforces database CHECK constraints on reporting currency format, FYE, and ECB rates, and skips ECB fetches for unsupported P&L currencies", async () => {
    const company = await companies.createCompany(user, "Constraint Check Ltd", gbLtd);
    await expect(
      database.query("UPDATE company SET reporting_currency = 'gbp' WHERE id = $1", [company.id]),
    ).rejects.toThrow(/check/i);
    await expect(
      database.query("UPDATE company SET reporting_currency = 'EURO' WHERE id = $1", [company.id]),
    ).rejects.toThrow(/check/i);
    await expect(
      database.query(
        "UPDATE company SET financial_year_end_month = 2, financial_year_end_day = 30 WHERE id = $1",
        [company.id],
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      database.query(
        `INSERT INTO ecb_reference_rate(rate_date, gbp_per_eur, usd_per_eur, source_url)
         VALUES ('2026-03-12', '0.80', '0', $1)`,
        [ECB_HISTORY_URL],
      ),
    ).rejects.toThrow(/check/i);

    const readRates = vi.fn(async () => []);
    const val = await reportingValuation(
      {
        issuedInvoices: [
          {
            id: "inv-chf",
            number: "INV-001",
            date: "2026-03-10",
            amount: { currency: "CHF", minorUnits: "1000" },
          },
        ],
        approvedTransactions: [],
        otherIncome: [],
      },
      "EUR",
      readRates,
    );
    expect(readRates).not.toHaveBeenCalled();
    expect(val.missingCount).toBe(1);
  });

  it("backfills usd_per_eur cleanly when upgrading a pre-0031 schema with existing ECB rows", async () => {
    const upgradeSchema = `reporting_fye_upgrade_${randomUUID().replaceAll("-", "")}`;
    const upgradeDb = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${upgradeSchema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${upgradeSchema}`);
      await upgradeDb.query(
        "CREATE TABLE ambial_migration(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      );
      const directory = new URL("../../migrations/", import.meta.url);
      for (const name of (await readdir(directory))
        .filter((file) => file.endsWith(".sql") && file < "0031")
        .sort()) {
        const sql = await readFile(new URL(name, directory), "utf8");
        await upgradeDb.query(sql);
        await upgradeDb.query("INSERT INTO ambial_migration(name, checksum) VALUES ($1, $2)", [
          name,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }
      await upgradeDb.query(
        `INSERT INTO ecb_reference_rate(rate_date, gbp_per_eur, gbp_per_usd, source_url)
         VALUES ('2026-03-10', '0.80', '0.64', $1),
                ('2026-03-11', '0.82', NULL, $1)`,
        [ECB_HISTORY_URL],
      );
      await migrate(upgradeDb);
      const rows = await upgradeDb.query<{ rate_date: string; usd_per_eur: string | null }>(
        "SELECT rate_date::text, usd_per_eur FROM ecb_reference_rate ORDER BY rate_date",
      );
      expect(rows.rows).toEqual([
        { rate_date: "2026-03-10", usd_per_eur: "1.25" },
        { rate_date: "2026-03-11", usd_per_eur: null },
      ]);
    } finally {
      await upgradeDb.end();
      await admin.query(`DROP SCHEMA ${upgradeSchema} CASCADE`);
    }
  });
});
