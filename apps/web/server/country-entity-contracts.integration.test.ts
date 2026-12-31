import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { type CountryPack, createCountryPackRegistry } from "@ambial/core/country";
import { createChartOfAccounts } from "@ambial/core/ledger";
import { createTaxSchedule } from "@ambial/core/tax";
import { gbCountryPack, ukVatRates } from "@ambial/countries/gb";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getBusinessCountries,
  isBusinessProfile,
  supportsDirectorLoan,
  supportsOwnerEquity,
} from "../lib/business-profile";
import {
  canRecordVatOn,
  getCompanyCapabilities,
  hasCountryModule,
} from "../lib/company-capabilities";
import { defaultFinancialYearEnd, defaultReportingCurrency } from "../lib/financial-year";
import { migrate } from "../scripts/migrate.mjs";
import { categoryStore } from "./categories/store";
import { companyStore } from "./company-store";
import { expenseStore } from "./expenses/store";
import { statementStore } from "./imports/statement-store";
import { invoiceStore } from "./invoice-store";
import { personalExpenseStore } from "./personal-expenses/store";
import { bankTreatmentStore } from "./treatments/store";
import { vatReturnStore } from "./vat-return/store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const HEADER =
  "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";

const nlVatSchedule = createTaxSchedule([
  {
    id: "nl-btw-21",
    code: "BTW21",
    name: "BTW hoog (21%)",
    percentage: "21",
    treatment: "standard",
  },
  { id: "nl-btw-9", code: "BTW9", name: "BTW laag (9%)", percentage: "9", treatment: "reduced" },
  { id: "nl-btw-0", code: "BTW0", name: "BTW nul (0%)", percentage: "0", treatment: "zero" },
]);

const nlCountryPack: CountryPack = {
  countryCode: "NL",
  name: "Netherlands",
  defaultCurrency: "EUR",
  defaultLocale: "nl-NL",
  defaultFiscalYearEnd: { month: 12, day: 31 },
  taxSystem: "vat",
  entityTypes: [
    {
      id: "nl-bv",
      label: "Besloten vennootschap (BV)",
      defaultChartOfAccounts: () =>
        createChartOfAccounts([
          { id: "bank-eur", code: "1100", name: "Bank EUR", type: "asset", currency: "EUR" },
        ]),
      defaultFiscalYearEnd: { month: 12, day: 31 },
      capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
    },
    {
      id: "nl-eenmanszaak",
      label: "Eenmanszaak",
      defaultChartOfAccounts: () =>
        createChartOfAccounts([
          { id: "bank-eur", code: "1100", name: "Bank EUR", type: "asset", currency: "EUR" },
        ]),
      defaultFiscalYearEnd: { month: 6, day: 30 },
      capabilities: { directorLoan: false, dividends: false, ownerEquity: true },
      modules: ["nl:urencriterium"],
    },
  ],
  taxSchedule: nlVatSchedule,
  fields: [],
  modules: ["nl:btw-return"],
};

const multiCountryRegistry = createCountryPackRegistry([gbCountryPack, nlCountryPack]);

describe.skipIf(!databaseUrl)(
  "Country/entity contracts, app-driven category seeding, and immutable expense tax snapshots",
  () => {
    const schema = `country_contracts_test_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    const database = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
    });

    const companies = companyStore(database, multiCountryRegistry);
    const settings = categoryStore(database, multiCountryRegistry);
    const statements = statementStore(database);
    const expenses = expenseStore(database);
    const personal = personalExpenseStore(database);
    const treatments = bankTreatmentStore(database);
    const invoices = invoiceStore(database);
    const vatReturns = vatReturnStore(database, async () => []);

    const owner = randomUUID();

    beforeAll(async () => {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await migrate(database);
      await database.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [owner, "Founder", "contracts-owner@example.test"],
      );
    });

    afterAll(async () => {
      await database.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    });

    it("supports a synthetic second non-GB country pack end-to-end across profiles, FYE, capabilities, app category seeding and switch guards", async () => {
      const nlBvProfile = { countryCode: "NL", businessType: "nl-bv" };
      const nlSoleProfile = { countryCode: "NL", businessType: "nl-eenmanszaak" };

      expect(getBusinessCountries(multiCountryRegistry).map((c) => c.code)).toEqual(["GB", "NL"]);
      expect(isBusinessProfile(nlBvProfile, multiCountryRegistry)).toBe(true);
      expect(isBusinessProfile(nlSoleProfile, multiCountryRegistry)).toBe(true);
      expect(isBusinessProfile({ countryCode: "GB", businessType: "limited-company" })).toBe(false);

      expect(supportsDirectorLoan(nlBvProfile, multiCountryRegistry)).toBe(true);
      expect(supportsOwnerEquity(nlBvProfile, multiCountryRegistry)).toBe(false);
      expect(supportsDirectorLoan(nlSoleProfile, multiCountryRegistry)).toBe(false);
      expect(supportsOwnerEquity(nlSoleProfile, multiCountryRegistry)).toBe(true);

      expect(defaultReportingCurrency(nlBvProfile, multiCountryRegistry)).toBe("EUR");
      expect(defaultFinancialYearEnd(nlBvProfile, multiCountryRegistry)).toEqual({
        month: 12,
        day: 31,
      });
      expect(defaultFinancialYearEnd(nlSoleProfile, multiCountryRegistry)).toEqual({
        month: 6,
        day: 30,
      });

      // Capabilities & modules resolve cleanly for NL without any GB hardcoding
      const bvCaps = getCompanyCapabilities({
        company: {
          businessProfile: nlBvProfile,
          vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
        },
        registry: multiCountryRegistry,
      });
      expect(bvCaps.directorLoans.create).toEqual({ status: "allowed" });
      expect(bvCaps.dividends.create).toEqual({ status: "allowed" });
      expect(bvCaps.ownerEquity.create).toEqual({
        status: "hidden",
        reason: "not-supported-by-entity",
      });
      expect(bvCaps.vat.supported).toBe(true);
      expect(bvCaps.vat.record).toEqual({ status: "allowed" });
      // UK-only VAT return report stays hidden for NL (which has nl:btw-return, not gb:vat-return)
      expect(bvCaps.vat.report).toEqual({ status: "hidden", reason: "not-supported-by-entity" });
      expect(hasCountryModule(bvCaps, "nl:btw-return")).toBe(true);
      expect(hasCountryModule(bvCaps, "nl:urencriterium")).toBe(false);
      expect(
        canRecordVatOn(
          {
            businessProfile: nlBvProfile,
            vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
          },
          "2026-03-01",
          "owner",
          multiCountryRegistry,
        ),
      ).toBe(true);

      const soleCaps = getCompanyCapabilities({
        company: {
          businessProfile: nlSoleProfile,
          vatSettings: { registered: false, effectiveFrom: null },
        },
        registry: multiCountryRegistry,
      });
      expect(soleCaps.ownerEquity.create).toEqual({ status: "allowed" });
      expect(soleCaps.directorLoans.create).toEqual({
        status: "hidden",
        reason: "not-supported-by-entity",
      });
      expect(hasCountryModule(soleCaps, "nl:urencriterium")).toBe(true);

      // Persist NL companies in PostgreSQL with zero schema changes and verify app-driven category seeding
      const nlBv = await companies.createCompany(owner, "Amsterdam Studio BV", nlBvProfile);
      expect(nlBv.reportingCurrency).toBe("EUR");
      expect(nlBv.financialYearEnd).toEqual({ month: 12, day: 31 });

      const bvCategories = await settings.loadCategories(owner, nlBv.id);
      expect(bvCategories.items.find((c) => c.id === "payroll")?.name).toBe("Salaries & payroll");
      expect(bvCategories.items.some((c) => c.description.includes("SA103"))).toBe(false);

      const nlSole = await companies.createCompany(owner, "Jan Freelance", nlSoleProfile);
      expect(nlSole.reportingCurrency).toBe("EUR");
      expect(nlSole.financialYearEnd).toEqual({ month: 6, day: 30 });
      const soleCategories = await settings.loadCategories(owner, nlSole.id);
      expect(soleCategories.items.some((c) => c.id === "payroll")).toBe(false);
      expect(soleCategories.items.some((c) => c.description.includes("SA103"))).toBe(false);

      // Verify UK sole trader still gets SA103-aligned categories from app-driven seeding (no SQL trigger)
      const triggerCheck = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema() AND t.tgname = 'company_categories_on_create'`,
      );
      expect(triggerCheck.rows[0]?.count).toBe("0");

      const ukSole = await companies.createCompany(owner, "Bristol Consulting", {
        countryCode: "GB",
        businessType: "uk-sole-trader",
      });
      expect(ukSole.financialYearEnd).toEqual({ month: 4, day: 5 });
      const ukSoleCategories = await settings.loadCategories(owner, ukSole.id);
      expect(ukSoleCategories.items.some((c) => c.description.includes("SA103"))).toBe(true);

      // Capability-driven switch guard blocks switching NL BV -> Eenmanszaak when VAT-registered NL -> GB is attempted
      await settings.saveCompanySettings(owner, nlBv.id, {
        vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      });
      await expect(
        settings.saveCompanySettings(owner, nlBv.id, {
          businessProfile: { countryCode: "GB", businessType: "uk-ltd" },
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      // Switching NL BV -> NL Eenmanszaak succeeds when no director loans/dividends exist
      await settings.saveCompanySettings(owner, nlBv.id, { businessProfile: nlSoleProfile });
      expect((await companies.getCompany(owner, nlBv.id))?.businessProfile).toEqual(nlSoleProfile);
    });

    it("persists immutable tax semantics on expenses and reversals and computes VAT returns even for retired rates", async () => {
      const company = await companies.createCompany(owner, "Tax Snapshot Ltd", {
        countryCode: "GB",
        businessType: "uk-ltd",
      });
      await settings.saveCompanySettings(owner, company.id, {
        vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      });
      const cat = (await settings.loadCategories(owner, company.id)).items.find((c) => !c.archived);
      if (!cat) throw new Error("Expected default category");

      const csv = [
        HEADER,
        "2026-04-12,tx-historic,CARD_PAYMENT,COMPLETED,Historic Rate Vendor,,Main GBP,GBP,-117.50,-117.50,GBP,-117.50,0.00,GBP,762.50,",
        "2026-04-10,tx-std,CARD_PAYMENT,COMPLETED,UK Cloud,,Main GBP,GBP,-120.00,-120.00,GBP,-120.00,0.00,GBP,880.00,",
      ].join("\n");
      const preview = await statements.preview(owner, company.id, csv);
      await statements.confirm(owner, company.id, csv, preview.fileHash);
      const txs = await statements.listTransactions(owner, company.id);
      const txStd = txs.find((t) => t.transactionId === "tx-std");
      const txHistoric = txs.find((t) => t.transactionId === "tx-historic");
      if (!txStd || !txHistoric) throw new Error("Expected imported transactions");

      // 1) Approve bank expense with UK 20% VAT, verify all 9 snapshot columns stored, then reverse and verify copied onto reversal
      await expenses.recordExpense(owner, company.id, {
        transactionId: txStd.id,
        evidenceHash: txStd.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
      });

      const storedExpense = await database.query(
        `SELECT vat_rate_id, vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
         FROM statement_expense WHERE company_id = $1 AND transaction_id = $2`,
        [company.id, txStd.id],
      );
      expect(storedExpense.rows[0]).toEqual({
        vat_rate_id: "uk-std-20",
        vat_rate_code: "STD20",
        vat_rate_name: "Standard rate (20%)",
        vat_rate_percentage: "20",
        vat_treatment: "standard",
        vat_recoverable: true,
      });

      await treatments.reverseExpense(owner, company.id, {
        transactionId: txStd.id,
        evidenceHash: txStd.evidenceHash,
        reason: "Check snapshot preservation on reversal",
      });
      const storedReversal = await database.query(
        `SELECT vat_rate_id, vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
         FROM statement_expense_reversal WHERE company_id = $1 AND transaction_id = $2`,
        [company.id, txStd.id],
      );
      expect(storedReversal.rows[0]).toEqual({
        vat_rate_id: "uk-std-20",
        vat_rate_code: "STD20",
        vat_rate_name: "Standard rate (20%)",
        vat_rate_percentage: "20",
        vat_treatment: "standard",
        vat_recoverable: true,
      });

      // 2) Personal expense persists full immutable tax snapshot too
      const personalExp = await personal.recordPersonalExpense(owner, company.id, {
        approvalId: randomUUID(),
        supplier: "Stationery Shop",
        purpose: "Notebooks",
        date: "2026-04-11",
        amount: { currency: "GBP", minorUnits: "6000" },
        category: cat.id,
        categoryName: cat.name,
        receiptId: null,
        vatRateId: ukVatRates.standard20.id,
      });
      const storedPersonal = await database.query(
        `SELECT vat_rate_id, vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
         FROM personal_expense WHERE company_id = $1 AND id = $2`,
        [company.id, personalExp.id],
      );
      expect(storedPersonal.rows[0]).toEqual({
        vat_rate_id: "uk-std-20",
        vat_rate_code: "STD20",
        vat_rate_name: "Standard rate (20%)",
        vat_rate_percentage: "20",
        vat_treatment: "standard",
        vat_recoverable: true,
      });

      // 3) Simulate a retired/historical VAT rate ("uk-std-17-5", absent from active ukVatSchedule)
      //    on BOTH a booked bank expense and a booked issued invoice -> VAT return MUST include both!
      await database.query(
        `INSERT INTO statement_expense (
           transaction_id, company_id, evidence_hash, category, currency, minor_units,
           expense_date, description, approved_by,
           vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
           vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
         ) VALUES (
           $1,$2,$3,$4,'GBP','11750','2026-04-12','Historic Rate Vendor',$5,
           'uk-std-17-5','10000','1750','0',
           'STD175','Historic standard rate (17.5%)','17.5','standard',true
         )`,
        [txHistoric.id, company.id, txHistoric.evidenceHash, cat.id, owner],
      );

      const historicInvoice = await invoices.createDraft(owner, company.id, {
        customer: "UK Client",
        buyer: {
          id: "b1",
          name: "UK Client",
          addressLine1: "1 High St",
          addressLine2: "",
          city: "London",
          postalCode: "SW1A 1AA",
          country: "United Kingdom",
          email: "ap@client.test",
        },
        seller: {
          name: "Tax Snapshot Ltd",
          addressLine1: "2 High St",
          addressLine2: "",
          city: "London",
          postalCode: "SW1A 1AA",
          country: "United Kingdom",
          email: "accounts@snapshot.test",
        },
        description: "Historic supply",
        amount: "117.50",
        currency: "GBP",
        issueDate: "2026-04-12",
        dueDate: "2026-05-12",
        sections: [
          {
            id: "s1",
            title: "Services",
            lines: [
              {
                id: "l1",
                description: "Services",
                quantity: "1",
                unit: "unit",
                rate: "100.00",
                tax: {
                  rateId: "uk-std-20",
                  code: "STD20",
                  name: "Standard rate (20%)",
                  percentage: "20",
                  treatment: "standard",
                },
              },
            ],
          },
        ],
      });
      const issued = await invoices.issue(
        owner,
        company.id,
        historicInvoice.id,
        historicInvoice.version,
        historicInvoice.invoice,
      );
      // Rewrite the persisted invoice snapshot in-place to simulate a retired historical rate ID
      await database.query(
        `UPDATE invoice
         SET terms = jsonb_set(
           terms,
           '{sections,0,lines,0,tax}',
           '{"rateId":"uk-std-17-5","code":"STD175","name":"Historic standard rate (17.5%)","percentage":"17.5","treatment":"standard"}'::jsonb
         )
         WHERE id = $1`,
        [issued.id],
      );

      const vatReturn = await vatReturns.loadUkVatReturn(owner, company.id, {
        from: "2026-04-01",
        to: "2026-06-30",
      });
      // Box 1: £17.50 from retired-rate invoice
      // Box 4: £10.00 (personal 20% VAT) + £17.50 (retired-rate bank expense) = £27.50
      // Box 5: £10.00 reclaimable
      // Box 6: £100; Box 7: £50 + £100 = £150
      expect(vatReturn.boxes.box1VatDueSales).toEqual({ currency: "GBP", minorUnits: "1750" });
      expect(vatReturn.boxes.box4VatReclaimedCurrPeriod).toEqual({
        currency: "GBP",
        minorUnits: "2750",
      });
      expect(vatReturn.boxes.box5NetVatDue).toEqual({ currency: "GBP", minorUnits: "1000" });
      expect(vatReturn.direction).toBe("reclaimable");
      expect(vatReturn.boxes.box6TotalValueSalesExVat).toBe("100");
      expect(vatReturn.boxes.box7TotalValuePurchasesExVat).toBe("150");
      expect(vatReturn.entries.map((e) => e.rateId)).toContain("uk-std-17-5");

      // 4) DB constraints reject partial VAT snapshots and non-zero percentages on zero-only treatments
      await expect(
        database.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, approval_id, approval_hash, supplier, expense_date,
             currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units
           ) VALUES ($1,$2,$3,$4,'h','Vendor','2026-04-12','GBP',1200,$5,'Test','uk-std-20',1000,200,0)`,
          [randomUUID(), company.id, owner, randomUUID(), cat.id],
        ),
      ).rejects.toThrow(/check/i);

      await expect(
        database.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, approval_id, approval_hash, supplier, expense_date,
             currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
             vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
           ) VALUES ($1,$2,$3,$4,'h','Vendor','2026-04-12','GBP',1000,$5,'Test','uk-exempt',1000,0,0,'EXEMPT','Exempt','20','exempt',false)`,
          [randomUUID(), company.id, owner, randomUUID(), cat.id],
        ),
      ).rejects.toThrow(/check/i);
    });

    it("migrates legacy GB business_type strings to canonical IDs and backfills expense VAT snapshots cleanly on 0039 upgrade", async () => {
      const upgradeSchema = `upgrade_0039_${randomUUID().replaceAll("-", "")}`;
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
          .filter((file) => file.endsWith(".sql") && file < "0039")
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
          [u, "Legacy Owner", "legacy-0039@example.test"],
        );
        const ltdId = randomUUID();
        const soleId = randomUUID();
        await upgradeDb.query(
          `INSERT INTO company (id, name, country_code, business_type, vat_registered, vat_effective_from)
           VALUES
             ($1, 'Legacy Ltd', 'GB', 'limited-company', true, '2026-01-01'),
             ($2, 'Legacy Sole', 'GB', 'sole-trader', false, NULL)`,
          [ltdId, soleId],
        );
        await upgradeDb.query(
          "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $3, 'owner'), ($2, $3, 'owner')",
          [ltdId, soleId, u],
        );
        // Insert a pre-0039 personal_expense with reverse-charge VAT
        const peId = randomUUID();
        await upgradeDb.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, approval_id, approval_hash, supplier, expense_date,
             currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units
           ) VALUES ($1,$2,$3,$4,'hash','US SaaS','2026-04-10','GBP',10000,'subscriptions','Cloud','uk-rc-20',10000,0,2000)`,
          [peId, ltdId, u, randomUUID()],
        );

        await migrate(upgradeDb);

        const migratedCompanies = await upgradeDb.query<{
          id: string;
          country_code: string;
          business_type: string;
        }>("SELECT id, country_code, business_type FROM company ORDER BY name");
        expect(migratedCompanies.rows).toEqual([
          { id: ltdId, country_code: "GB", business_type: "uk-ltd" },
          { id: soleId, country_code: "GB", business_type: "uk-sole-trader" },
        ]);

        const migratedPersonal = await upgradeDb.query(
          `SELECT vat_rate_id, vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
           FROM personal_expense WHERE id = $1`,
          [peId],
        );
        expect(migratedPersonal.rows[0]).toEqual({
          vat_rate_id: "uk-rc-20",
          vat_rate_code: "RC20",
          vat_rate_name: "Reverse charge (20%)",
          vat_rate_percentage: "20",
          vat_treatment: "reverse-charge",
          vat_recoverable: true,
        });
      } finally {
        await upgradeDb.end();
        await admin.query(`DROP SCHEMA IF EXISTS ${upgradeSchema} CASCADE`);
      }
    });
  },
);
