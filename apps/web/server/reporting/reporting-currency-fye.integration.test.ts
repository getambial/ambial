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
import { ECB_HISTORY_URL, ECB_SOURCE } from "./fx/ecb";
import { reportingValuation } from "./sterling-valuation";
import { reportingStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbLtd = { countryCode: "GB", businessType: "uk-ltd" } as const;
const gbSole = { countryCode: "GB", businessType: "uk-sole-trader" } as const;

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
    // Seed raw EUR -> <ISO> ECB observations for 2026-03-10 and 2026-03-31:
    // 1 EUR = 0.80 GBP, 1 EUR = 1.25 USD, 1 EUR = 0.96 CHF, 1 EUR = 160 JPY.
    await database.query(
      `INSERT INTO fx_reference_rate(source, rate_date, base_currency, quote_currency, rate, source_url)
       VALUES
         ($1, '2026-03-10', 'EUR', 'GBP', 0.80, $2),
         ($1, '2026-03-10', 'EUR', 'USD', 1.25, $2),
         ($1, '2026-03-10', 'EUR', 'CHF', 0.96, $2),
         ($1, '2026-03-10', 'EUR', 'JPY', 160, $2),
         ($1, '2026-03-31', 'EUR', 'GBP', 0.80, $2),
         ($1, '2026-03-31', 'EUR', 'USD', 1.25, $2),
         ($1, '2026-03-31', 'EUR', 'CHF', 0.96, $2),
         ($1, '2026-03-31', 'EUR', 'JPY', 160, $2)`,
      [ECB_SOURCE, ECB_HISTORY_URL],
    );
    await database.query(
      `INSERT INTO fx_reference_rate_refresh(source, source_url, last_attempt_at, last_success_at, latest_date)
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, '2026-12-31')`,
      [ECB_SOURCE, ECB_HISTORY_URL],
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

    const custom = await companies.createCompany(user, "Custom Swiss Ltd", gbLtd, {
      reportingCurrency: "CHF",
      financialYearEnd: { month: 6, day: 30 },
    });
    expect(await companies.getCompany(user, custom.id)).toMatchObject({
      reportingCurrency: "CHF",
      financialYearEnd: { month: 6, day: 30 },
    });

    // Validation rejects non-ECB (KWD) and discontinued ECB (BGN) reporting currencies and impossible dates
    await expect(
      companies.createCompany(user, "Bad Currency", gbLtd, {
        reportingCurrency: "KWD" as unknown as "GBP",
      }),
    ).rejects.toThrow();
    await expect(
      companies.createCompany(user, "Discontinued BGN", gbLtd, {
        reportingCurrency: "BGN" as unknown as "GBP",
      }),
    ).rejects.toThrow();
    await expect(
      settings.saveCompanySettings(user, custom.id, {
        reportingCurrency: "BGN" as unknown as "GBP",
      }),
    ).rejects.toMatchObject({ code: "validation" });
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
      reportingCurrency: "CHF",
      financialYearEnd: { month: 9, day: 30 },
    });
    expect(unchangedCurrency.reportingCurrency).toBe("CHF");
    expect(unchangedCurrency.financialYearEnd).toEqual({ month: 9, day: 30 });

    // Unlocking allows changing reportingCurrency to JPY
    await locks.updateLockDate(user, custom.id, { lockDate: null, reason: "Change base currency" });
    await settings.saveCompanySettings(user, custom.id, { reportingCurrency: "JPY" });
    expect((await companies.getCompany(user, custom.id))?.reportingCurrency).toBe("JPY");
  });

  it("values multi-currency P&L, Balance Sheet cash and Accountant Pack in EUR, USD, CHF and 0-decimal JPY", async () => {
    const company = await companies.createCompany(user, "Euro Studio Ltd", gbLtd, {
      reportingCurrency: "EUR",
      financialYearEnd: { month: 3, day: 31 },
    });
    const cats = (await settings.loadCategories(user, company.id)).items.filter((c) => !c.archived);
    const cat = cats[0];
    if (!cat) throw new Error("Expected default category");

    // Seed 3 wallets (GBP, EUR, USD) on 2026-03-10
    // Balances: GBP £80.00 (= €100.00 / $125.00 / CHF 96.00 / JPY 16,000),
    //           EUR €200.00 (= $250.00 / CHF 192.00 / JPY 32,000),
    //           USD $125.00 (= €100.00 / CHF 96.00 / JPY 16,000)
    // Expenses: GBP £80.00 (= €100.00) + USD $125.00 (= €100.00)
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
      approvalId: randomUUID(),
      transactionId: gbpTx.id,
      evidenceHash: gbpTx.evidenceHash,
      category: cat.id,
      categoryName: cat.name,
      expenseDescription: "UK hosting",
    });
    await expenses.recordExpense(user, company.id, {
      approvalId: randomUUID(),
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
      total: { currency: "EUR", minorUnits: "40000" },
    });

    // 2) Switch reporting currency to USD (triangulates GBP -> USD via EUR)
    await settings.saveCompanySettings(user, company.id, { reportingCurrency: "USD" });

    const usdPnl = await reports.loadProfitAndLoss(user, company.id, {
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(usdPnl.valuation).toMatchObject({
      currency: "USD",
      income: { currency: "USD", minorUnits: "62500" },
      expenses: { currency: "USD", minorUnits: "25000" },
      profit: { currency: "USD", minorUnits: "37500" },
      missingCount: 0,
    });

    const usdBs = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(usdBs.cashValuation).toMatchObject({
      currency: "USD",
      missingCount: 0,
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
    expect(cashCsv).toContain('"Rate basis"');
    expect(cashCsv).toContain('"Valued (USD)"');
    expect(cashCsv).toContain('"Total","USD","2026-03-31","","","","",500.00,"total"');

    // 3) Switch reporting currency to 0-decimal JPY (triangulates GBP & USD -> JPY via EUR)
    await settings.saveCompanySettings(user, company.id, { reportingCurrency: "JPY" });
    const jpyPnl = await reports.loadProfitAndLoss(user, company.id, {
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(jpyPnl.valuation).toMatchObject({
      currency: "JPY",
      // €500 * 160 = ¥80,000; (£80 + $125 = €200) * 160 = ¥32,000; profit = ¥48,000
      income: { currency: "JPY", minorUnits: "80000" },
      expenses: { currency: "JPY", minorUnits: "32000" },
      profit: { currency: "JPY", minorUnits: "48000" },
      missingCount: 0,
    });
    const jpyBs = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(jpyBs.cashValuation).toMatchObject({
      currency: "JPY",
      missingCount: 0,
      // €400 * 160 = ¥64,000
      total: { currency: "JPY", minorUnits: "64000" },
    });
  });

  it("enforces database CHECK constraints on fx_reference_rate and skips ECB fetches for non-ECB native currencies (KWD)", async () => {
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
        `INSERT INTO fx_reference_rate(source, rate_date, base_currency, quote_currency, rate, source_url)
         VALUES ($1, '2026-03-12', 'EUR', 'USD', 0, $2)`,
        [ECB_SOURCE, ECB_HISTORY_URL],
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      database.query(
        `INSERT INTO fx_reference_rate(source, rate_date, base_currency, quote_currency, rate, source_url)
         VALUES ($1, '2026-03-12', 'EUR', 'EUR', 1, $2)`,
        [ECB_SOURCE, ECB_HISTORY_URL],
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      database.query(
        `INSERT INTO fx_reference_rate(source, rate_date, base_currency, quote_currency, rate, source_url)
         VALUES ($1, '2026-03-12', 'EUR', 'USD', 'NaN'::numeric, $2)`,
        [ECB_SOURCE, ECB_HISTORY_URL],
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      database.query(
        `INSERT INTO fx_reference_rate(source, rate_date, base_currency, quote_currency, rate, source_url)
         VALUES ($1, '2026-03-12', 'EUR', 'USD', 'Infinity'::numeric, $2)`,
        [ECB_SOURCE, ECB_HISTORY_URL],
      ),
    ).rejects.toThrow(/check/i);

    const readRates = vi.fn(async () => []);
    const val = await reportingValuation(
      {
        issuedInvoices: [
          {
            id: "inv-kwd",
            number: "INV-001",
            date: "2026-03-10",
            amount: { currency: "KWD", minorUnits: "1000" },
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
    expect(val.income).toBeNull();

    // Historical BGN entries (pre-2026) still trigger ECB lookup and value cleanly
    const readHistoricalBgn = vi.fn(async () => [
      {
        date: "2025-12-31",
        from: "EUR" as const,
        to: "BGN" as const,
        rate: "1.9558",
        source: ECB_HISTORY_URL,
      },
      {
        date: "2025-12-31",
        from: "EUR" as const,
        to: "GBP" as const,
        rate: "0.85",
        source: ECB_HISTORY_URL,
      },
    ]);
    const bgnVal = await reportingValuation(
      {
        issuedInvoices: [
          {
            id: "inv-bgn-2025",
            number: "INV-2025",
            date: "2025-12-31",
            amount: { currency: "BGN", minorUnits: "19558" },
          },
        ],
        approvedTransactions: [],
        otherIncome: [],
      },
      "GBP",
      readHistoricalBgn,
    );
    expect(readHistoricalBgn).toHaveBeenCalledTimes(1);
    expect(bgnVal.income).toEqual({ currency: "GBP", minorUnits: "8500" });
    expect(bgnVal.missingCount).toBe(0);
  });

  it("preserves raw EUR -> GBP evidence across 0038 upgrade (usable offline) while dropping derived USD and resetting refresh state", async () => {
    const upgradeSchema = `fx_upgrade_${randomUUID().replaceAll("-", "")}`;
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
        .filter((file) => file.endsWith(".sql") && file < "0038")
        .sort()) {
        const sql = await readFile(new URL(name, directory), "utf8");
        await upgradeDb.query(sql);
        await upgradeDb.query("INSERT INTO ambial_migration(name, checksum) VALUES ($1, $2)", [
          name,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }
      const legacyImportedAt = "2026-03-10T16:00:00.000Z";
      await upgradeDb.query(
        `INSERT INTO ecb_reference_rate(rate_date, gbp_per_eur, gbp_per_usd, usd_per_eur, source_url, imported_at)
         VALUES ('2026-03-10', '0.80', '0.64', '1.25', $1, $2::timestamptz)`,
        [ECB_HISTORY_URL, legacyImportedAt],
      );
      await upgradeDb.query(
        `INSERT INTO ecb_reference_rate_refresh(source_url, last_attempt_at, last_success_at, latest_date)
         VALUES ($1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, '2026-12-31')`,
        [ECB_HISTORY_URL],
      );

      await migrate(upgradeDb);

      // Legacy tables dropped; refresh state starts empty so full 30+ currency backfill runs when online,
      // while trustworthy raw EUR -> GBP observations remain immediately available even offline.
      const refreshRows = await upgradeDb.query("SELECT * FROM fx_reference_rate_refresh");
      expect(refreshRows.rows).toEqual([]);
      const rateRows = await upgradeDb.query<{
        rate_date: string;
        base_currency: string;
        quote_currency: string;
        rate: string;
        source_url: string;
        fetched_at: Date;
      }>(
        "SELECT rate_date::text, base_currency, quote_currency, rate::text, source_url, fetched_at FROM fx_reference_rate",
      );
      expect(rateRows.rows).toEqual([
        {
          rate_date: "2026-03-10",
          base_currency: "EUR",
          quote_currency: "GBP",
          rate: "0.80",
          source_url: ECB_HISTORY_URL,
          fetched_at: new Date(legacyImportedAt),
        },
      ]);
      const legacy = await upgradeDb.query<{ present: string | null }>(
        "SELECT to_regclass('ecb_reference_rate')::text AS present",
      );
      expect(legacy.rows[0]?.present).toBeNull();

      // Offline ECB endpoint after upgrade still serves preserved EUR -> GBP observations
      const { ecbRateStore } = await import("./fx/store");
      const offlineStore = ecbRateStore(upgradeDb, async () => {
        throw new Error("Offline");
      });
      const served = await offlineStore.loadEcbRates("2026-03-10", "2026-03-10");
      expect(served).toEqual([
        {
          date: "2026-03-10",
          from: "EUR",
          to: "GBP",
          rate: "0.80",
          source: ECB_HISTORY_URL,
        },
      ]);
    } finally {
      await upgradeDb.end();
      await admin.query(`DROP SCHEMA ${upgradeSchema} CASCADE`);
    }
  });
});
