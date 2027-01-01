import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { type CountryPack, createCountryPackRegistry } from "@ambial/core/country";
import { createTaxSchedule } from "@ambial/core/tax";
import { gbCountryPack, ukLtdChartOfAccounts, ukVatRates } from "@ambial/countries/gb";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getBusinessCountries, isBusinessProfile } from "../lib/business-profile";
import { getCompanyCapabilities } from "../lib/company-capabilities";
import { defaultFinancialYearEnd, defaultReportingCurrency } from "../lib/financial-year";
import { migrate } from "../scripts/migrate.mjs";
import { categoryStore } from "./categories/store";
import { companyCapabilitiesStore } from "./company-capabilities";
import { companyStore } from "./company-store";
import { directorLoanStore } from "./director-loans/store";
import { expenseStore } from "./expenses/store";
import { statementStore } from "./imports/statement-store";
import { invoiceStore } from "./invoice-store";
import { personalExpenseStore } from "./personal-expenses/store";
import { bankTreatmentStore } from "./treatments/store";
import { vatReturnStore } from "./vat-return/store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const sampleChart = ukLtdChartOfAccounts;

const nlCountryPack: CountryPack = {
  countryCode: "NL",
  name: "Netherlands",
  defaultCurrency: "EUR",
  defaultLocale: "nl-NL",
  defaultFiscalYearEnd: { month: 12, day: 31 },
  taxSystem: "vat",
  taxSchedule: createTaxSchedule([
    {
      id: "nl-std-21",
      code: "BTW21",
      name: "Standaard tarief (21%)",
      percentage: "21",
      treatment: "standard",
    },
    {
      id: "nl-red-9",
      code: "BTW9",
      name: "Verlaagd tarief (9%)",
      percentage: "9",
      treatment: "reduced",
    },
    {
      id: "nl-zero",
      code: "BTW0",
      name: "Nultarief (0%)",
      percentage: "0",
      treatment: "zero",
    },
  ]),
  fields: [],
  entityTypes: [
    {
      id: "nl-bv",
      label: "Besloten Vennootschap (BV)",
      defaultChartOfAccounts: sampleChart,
      defaultFiscalYearEnd: { month: 12, day: 31 },
      capabilities: { directorLoan: true, dividends: true, ownerEquity: false },
    },
    {
      id: "nl-eenmanszaak",
      label: "Eenmanszaak",
      defaultChartOfAccounts: sampleChart,
      defaultFiscalYearEnd: { month: 6, day: 30 },
      capabilities: { directorLoan: false, dividends: false, ownerEquity: true },
    },
    {
      id: "nl-loan-only",
      label: "Loan-only test entity",
      defaultChartOfAccounts: sampleChart,
      capabilities: { directorLoan: true, dividends: false, ownerEquity: false },
    },
    {
      id: "nl-div-only",
      label: "Dividend-only test entity",
      defaultChartOfAccounts: sampleChart,
      capabilities: { directorLoan: false, dividends: true, ownerEquity: false },
    },
  ],
  modules: ["nl:btw-aangifte"],
};

const usCountryPack: CountryPack = {
  countryCode: "US",
  name: "United States",
  defaultCurrency: "USD",
  defaultLocale: "en-US",
  defaultFiscalYearEnd: { month: 12, day: 31 },
  taxSystem: "none",
  taxSchedule: createTaxSchedule([]),
  fields: [],
  entityTypes: [
    {
      id: "us-llc",
      label: "Limited Liability Company (LLC)",
      defaultChartOfAccounts: sampleChart,
      capabilities: { directorLoan: false, dividends: false, ownerEquity: true },
    },
  ],
};

const multiCountryRegistry = createCountryPackRegistry([
  gbCountryPack,
  nlCountryPack,
  usCountryPack,
]);

const HEADER =
  "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";

const ukBuyer = {
  id: "b1",
  name: "UK Client",
  addressLine1: "1 High St",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
  email: "ap@client.test",
};

const ukSeller = {
  name: "Tax Snapshot Ltd",
  addressLine1: "2 High St",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
  email: "accounts@snapshot.test",
};

describe.skipIf(!databaseUrl)(
  "Country/entity contracts, app-driven category seeding, and immutable expense tax snapshots",
  () => {
    const schema = `country_contracts_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    const database = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
    });

    const companies = companyStore(database, multiCountryRegistry);
    const settings = categoryStore(database, multiCountryRegistry);
    const statements = statementStore(database);
    const expenses = expenseStore(database, multiCountryRegistry);
    const personal = personalExpenseStore(database, multiCountryRegistry);
    const treatments = bankTreatmentStore(database, multiCountryRegistry);
    const loans = directorLoanStore(database, multiCountryRegistry);
    const capabilities = companyCapabilitiesStore(database, multiCountryRegistry);
    const invoices = invoiceStore(database);
    const vatReturns = vatReturnStore(database, async () => [], multiCountryRegistry);

    const owner = randomUUID();

    beforeAll(async () => {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await migrate(database);
      await database.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [owner, "Multi-Country Owner", "multi-country@example.test"],
      );
    });

    afterAll(async () => {
      await database.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    });

    it("supports synthetic NL & US packs end-to-end across VAT isolation, asymmetric capabilities, VAT-system gating, and profile reconciliation", async () => {
      // 1) Pure helpers derive countries, FYE, currency, and capabilities directly from the registry
      const countries = getBusinessCountries(multiCountryRegistry);
      expect(countries.map((c) => c.code)).toEqual(["GB", "NL", "US"]);
      const nlBvProfile = { countryCode: "NL", businessType: "nl-bv" };
      const nlSoleProfile = { countryCode: "NL", businessType: "nl-eenmanszaak" };
      expect(isBusinessProfile(nlBvProfile, multiCountryRegistry)).toBe(true);
      expect(defaultReportingCurrency(nlBvProfile, multiCountryRegistry)).toBe("EUR");
      expect(defaultFinancialYearEnd(nlBvProfile, multiCountryRegistry)).toEqual({
        month: 12,
        day: 31,
      });
      expect(defaultFinancialYearEnd(nlSoleProfile, multiCountryRegistry)).toEqual({
        month: 6,
        day: 30,
      });
      const nlCaps = getCompanyCapabilities({
        company: {
          businessProfile: nlBvProfile,
          vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
        },
        registry: multiCountryRegistry,
      });
      expect(nlCaps.modules).toEqual(["nl:btw-aangifte"]);
      expect(nlCaps.vat.supported).toBe(true);
      expect(nlCaps.vat.record).toEqual({ status: "allowed" });
      expect(nlCaps.vat.report).toEqual({ status: "hidden", reason: "not-supported-by-entity" });

      // 2) Verify SQL trigger is gone in this schema and app-driven seeding works for NL, US, and GB
      const triggerCheck = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema() AND t.tgname = 'company_categories_on_create'`,
      );
      expect(triggerCheck.rows[0]?.count).toBe("0");

      const nlBv = await companies.createCompany(owner, "Amsterdam Studio BV", nlBvProfile);
      expect(nlBv.reportingCurrency).toBe("EUR");
      expect(nlBv.financialYearEnd).toEqual({ month: 12, day: 31 });
      const bvCategories = await settings.loadCategories(owner, nlBv.id);
      expect(bvCategories.items.some((c) => c.id === "bank-fees")).toBe(true);
      expect(
        bvCategories.items.some((c) => c.id === "payroll" && c.name === "Salaries & payroll"),
      ).toBe(true);
      expect(bvCategories.items.some((c) => c.description.includes("SA103"))).toBe(false);

      // 3) Book an actual NL 21% VAT expense through expenseStore -> UK VAT return MUST stay hidden & 404!
      await settings.saveCompanySettings(owner, nlBv.id, {
        vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      });
      const nlCsv = [
        HEADER,
        "2026-04-10,nl-exp-1,CARD_PAYMENT,COMPLETED,Dutch Hosting,,Main EUR,EUR,-121.00,-121.00,EUR,-121.00,0.00,EUR,879.00,",
      ].join("\n");
      const nlPreview = await statements.preview(owner, nlBv.id, nlCsv);
      await statements.confirm(owner, nlBv.id, nlCsv, nlPreview.fileHash);
      const nlTx = (await statements.listTransactions(owner, nlBv.id))[0];
      const nlCat = bvCategories.items.find((c) => c.id === "subscriptions");
      if (!nlTx || !nlCat) throw new Error("Expected NL transaction and category");

      await expenses.recordExpense(owner, nlBv.id, {
        approvalId: randomUUID(),
        transactionId: nlTx.id,
        evidenceHash: nlTx.evidenceHash,
        category: nlCat.id,
        categoryName: nlCat.name,
        vatRateId: "nl-std-21",
      });
      const nlStored = await database.query(
        `SELECT vat_rate_id, vat_rate_code, vat_rate_percentage, vat_treatment, vat_recoverable,
                net_minor_units, vat_minor_units
         FROM statement_expense WHERE company_id = $1 AND transaction_id = $2`,
        [nlBv.id, nlTx.id],
      );
      expect(nlStored.rows[0]).toEqual({
        vat_rate_id: "nl-std-21",
        vat_rate_code: "BTW21",
        vat_rate_percentage: "21",
        vat_treatment: "standard",
        vat_recoverable: true,
        net_minor_units: "10000",
        vat_minor_units: "2100",
      });

      const nlLiveCaps = await capabilities.loadCapabilities(owner, nlBv.id);
      expect(nlLiveCaps?.vat.report).toEqual({
        status: "hidden",
        reason: "not-supported-by-entity",
      });
      // Loading the NL company through a GB-only registry (unresolved foreign pack) also keeps vat.report hidden!
      const gbOnlyCaps = await companyCapabilitiesStore(database).loadCapabilities(owner, nlBv.id);
      expect(gbOnlyCaps?.vat.report).toEqual({
        status: "hidden",
        reason: "not-supported-by-entity",
      });
      await expect(
        vatReturns.loadUkVatReturn(owner, nlBv.id, { from: "2026-04-01", to: "2026-06-30" }),
      ).rejects.toMatchObject({ code: "not-found" });

      // Deregistering VAT on NL still keeps UK VAT return hidden and blocks switching NL -> GB
      await settings.saveCompanySettings(owner, nlBv.id, {
        vatSettings: { registered: false, effectiveFrom: null },
      });
      expect((await capabilities.loadCapabilities(owner, nlBv.id))?.vat.report).toEqual({
        status: "hidden",
        reason: "not-supported-by-entity",
      });
      await expect(
        settings.saveCompanySettings(owner, nlBv.id, {
          businessProfile: { countryCode: "GB", businessType: "uk-ltd" },
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      // 4) Non-VAT country pack (US, taxSystem: "none") rejects VAT registration
      const usCo = await companies.createCompany(owner, "Austin LLC", {
        countryCode: "US",
        businessType: "us-llc",
      });
      expect(usCo.reportingCurrency).toBe("USD");
      await expect(
        settings.saveCompanySettings(owner, usCo.id, {
          vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
        }),
      ).rejects.toMatchObject({ code: "validation" });

      // 5) Asymmetric entity capabilities: directorLoan vs dividends are enforced independently
      const loanOnly = await companies.createCompany(owner, "Loan Only Co", {
        countryCode: "NL",
        businessType: "nl-loan-only",
      });
      const divOnly = await companies.createCompany(owner, "Dividend Only Co", {
        countryCode: "NL",
        businessType: "nl-div-only",
      });
      const asymCsv = [
        HEADER,
        "2026-04-12,asym-out,TRANSFER,COMPLETED,Distribution,,Main EUR,EUR,-100.00,-100.00,EUR,-100.00,0.00,EUR,400.00,",
        "2026-04-10,asym-in,TOPUP,COMPLETED,Director Advance,,Main EUR,EUR,500.00,500.00,EUR,500.00,0.00,EUR,500.00,",
      ].join("\n");
      for (const co of [loanOnly, divOnly]) {
        const p = await statements.preview(owner, co.id, asymCsv);
        await statements.confirm(owner, co.id, asymCsv, p.fileHash);
      }
      const loanTxs = await statements.listTransactions(owner, loanOnly.id);
      const divTxs = await statements.listTransactions(owner, divOnly.id);
      const loanIn = loanTxs.find((t) => t.transactionId === "asym-in");
      const loanOut = loanTxs.find((t) => t.transactionId === "asym-out");
      const divIn = divTxs.find((t) => t.transactionId === "asym-in");
      const divOut = divTxs.find((t) => t.transactionId === "asym-out");
      if (!loanIn || !loanOut || !divIn || !divOut) throw new Error("Expected asymmetric txs");

      await loans.recordDirectorLoan(owner, loanOnly.id, {
        transactionId: loanIn.id,
        evidenceHash: loanIn.evidenceHash,
        approvalId: randomUUID(),
      });
      await expect(
        treatments.recordTreatment(owner, loanOnly.id, {
          approvalId: randomUUID(),
          transactionId: loanOut.id,
          evidenceHash: loanOut.evidenceHash,
          kind: "dividend",
        }),
      ).rejects.toMatchObject({ code: "validation" });

      await treatments.recordTreatment(owner, divOnly.id, {
        approvalId: randomUUID(),
        transactionId: divOut.id,
        evidenceHash: divOut.evidenceHash,
        kind: "dividend",
      });
      await expect(
        loans.recordDirectorLoan(owner, divOnly.id, {
          transactionId: divIn.id,
          evidenceHash: divIn.evidenceHash,
          approvalId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "validation" });

      // 6) Initial confirmation of an unconfirmed company:
      //    (a) Neutral initial categories reconcile to UK Sole Trader SA103 on confirmation while
      //        preserving customised, archived, and custom categories.
      const unconfirmed = await companies.createCompany(owner, "Confirming Sole Trader");
      const initialCats = await settings.loadCategories(owner, unconfirmed.id);
      expect(initialCats.items.find((c) => c.id === "payroll")?.name).toBe("Salaries & payroll");
      const customId = randomUUID();
      const editedCats = initialCats.items.map((c) =>
        c.id === "travel"
          ? { ...c, name: "Custom Travel Name" }
          : c.id === "repairs"
            ? { ...c, archived: true }
            : c,
      );
      editedCats.push({
        id: customId,
        name: "Studio Props",
        description: "Bespoke props",
        group: "other",
        archived: false,
      });
      const savedEdited = await settings.saveCompanySettings(owner, unconfirmed.id, {
        categories: { revision: initialCats.revision, items: editedCats },
      });
      const revBeforeConfirm = savedEdited.categories?.revision ?? 0;

      const confirmed = await settings.saveCompanySettings(owner, unconfirmed.id, {
        businessProfile: { countryCode: "GB", businessType: "uk-sole-trader" },
      });
      expect(confirmed.categories?.revision).toBe(revBeforeConfirm + 1);
      expect(confirmed.categories?.items.some((c) => c.id === "payroll")).toBe(false);
      expect(confirmed.categories?.items.find((c) => c.id === "office")?.description).toContain(
        "SA103",
      );
      expect(confirmed.categories?.items.find((c) => c.id === "travel")?.name).toBe(
        "Custom Travel Name",
      );
      expect(confirmed.categories?.items.find((c) => c.id === "repairs")?.archived).toBe(true);
      expect(confirmed.categories?.items.find((c) => c.id === customId)?.name).toBe("Studio Props");

      //    (b) Unconfirmed company with an existing director-loan record CANNOT confirm uk-sole-trader!
      const legacyLoanCo = await companies.createCompany(owner, "Legacy Unconfirmed Loan Co");
      const lp = await statements.preview(owner, legacyLoanCo.id, asymCsv);
      await statements.confirm(owner, legacyLoanCo.id, asymCsv, lp.fileHash);
      const lTx = (await statements.listTransactions(owner, legacyLoanCo.id)).find(
        (t) => t.transactionId === "asym-in",
      );
      if (!lTx) throw new Error("Expected legacy loan tx");
      const legacyPartyId = (
        await database.query<{ id: string }>(
          "SELECT id FROM company_party WHERE company_id = $1 LIMIT 1",
          [legacyLoanCo.id],
        )
      ).rows[0]?.id;
      await database.query(
        `INSERT INTO director_loan_advance (company_id, transaction_id, evidence_hash, currency, minor_units, lender_user_id, party_id, approved_by)
         VALUES ($1, $2, $3, 'EUR', 50000, $4, $5, $4)`,
        [legacyLoanCo.id, lTx.id, lTx.evidenceHash, owner, legacyPartyId],
      );
      await expect(
        settings.saveCompanySettings(owner, legacyLoanCo.id, {
          businessProfile: { countryCode: "GB", businessType: "uk-sole-trader" },
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      //    (b2) Unconfirmed company with legacy UK VAT invoice CANNOT confirm foreign NL pack (would strand UK VAT return),
      //         but CAN confirm GB / uk-ltd while retaining historical UK VAT return access!
      const legacyVatCo = await companies.createCompany(owner, "Legacy Unconfirmed VAT Co", {
        countryCode: "GB",
        businessType: "uk-ltd",
      });
      await settings.saveCompanySettings(owner, legacyVatCo.id, {
        vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      });
      const legacyDraft = await invoices.createDraft(owner, legacyVatCo.id, {
        customer: ukBuyer.name,
        buyer: ukBuyer,
        seller: ukSeller,
        description: "Legacy zero-rated UK supply",
        amount: "100.00",
        currency: "GBP",
        issueDate: "2026-04-10",
        dueDate: "2026-04-20",
        sections: [
          {
            id: "s1",
            title: "Books",
            lines: [
              {
                id: "l1",
                description: "Books",
                quantity: "1",
                unit: "unit",
                rate: "100.00",
                tax: {
                  rateId: ukVatRates.zero.id,
                  code: ukVatRates.zero.code,
                  name: ukVatRates.zero.name,
                  percentage: ukVatRates.zero.percentage,
                  treatment: ukVatRates.zero.treatment,
                },
              },
            ],
          },
        ],
      });
      await invoices.issue(
        owner,
        legacyVatCo.id,
        legacyDraft.id,
        legacyDraft.version,
        legacyDraft.invoice,
      );
      await database.query(
        "UPDATE company SET country_code = NULL, business_type = NULL, vat_registered = false, vat_effective_from = NULL WHERE id = $1",
        [legacyVatCo.id],
      );
      await expect(
        settings.saveCompanySettings(owner, legacyVatCo.id, { businessProfile: nlBvProfile }),
      ).rejects.toMatchObject({ code: "conflict" });
      // Historical UK VAT return remains accessible and confirming GB / uk-ltd succeeds
      const legacyRet = await vatReturns.loadUkVatReturn(owner, legacyVatCo.id, {
        from: "2026-04-01",
        to: "2026-06-30",
      });
      expect(legacyRet.boxes.box6TotalValueSalesExVat).toBe("100");
      await settings.saveCompanySettings(owner, legacyVatCo.id, {
        businessProfile: { countryCode: "GB", businessType: "uk-ltd" },
      });
      expect((await capabilities.loadCapabilities(owner, legacyVatCo.id))?.vat.report).toEqual({
        status: "historical",
        reason: "not-enabled",
      });

      //    (b3) Combined { businessProfile, categories } save increments category revision only ONCE
      const combinedCo = await companies.createCompany(owner, "Combined Save Co");
      const combinedInit = await settings.loadCategories(owner, combinedCo.id);
      const combinedSaved = await settings.saveCompanySettings(owner, combinedCo.id, {
        businessProfile: { countryCode: "GB", businessType: "uk-sole-trader" },
        categories: {
          revision: combinedInit.revision,
          items: [
            ...combinedInit.items,
            {
              id: randomUUID(),
              name: "Custom Combined",
              description: "Added during confirmation",
              group: "other",
              archived: false,
            },
          ],
        },
      });
      expect(combinedSaved.categories?.revision).toBe(combinedInit.revision + 1);
      expect(combinedSaved.categories?.items.some((c) => c.id === "payroll")).toBe(false);
      expect(combinedSaved.categories?.items.some((c) => c.name === "Custom Combined")).toBe(true);

      //    (c) Deregistered country switches are blocked by EVERY VAT history source (reversal, personal, zero-rated invoice, credit note)
      const makeDeregisteredGb = async (name: string) => {
        const co = await companies.createCompany(owner, name, {
          countryCode: "GB",
          businessType: "uk-ltd",
        });
        await settings.saveCompanySettings(owner, co.id, {
          vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
        });
        return co;
      };
      // Source 1: reversed bank expense
      const coRev = await makeDeregisteredGb("VAT Reversal Switch Ltd");
      const revCsv = [
        HEADER,
        "2026-04-10,sw-rev,CARD_PAYMENT,COMPLETED,Cloud,,Main GBP,GBP,-120.00,-120.00,GBP,-120.00,0.00,GBP,880.00,",
      ].join("\n");
      const rp = await statements.preview(owner, coRev.id, revCsv);
      await statements.confirm(owner, coRev.id, revCsv, rp.fileHash);
      const revTx = (await statements.listTransactions(owner, coRev.id))[0];
      const revCat = (await settings.loadCategories(owner, coRev.id)).items[0];
      if (!revTx || !revCat) throw new Error("Expected reversal fixture");
      await expenses.recordExpense(owner, coRev.id, {
        approvalId: randomUUID(),
        transactionId: revTx.id,
        evidenceHash: revTx.evidenceHash,
        category: revCat.id,
        categoryName: revCat.name,
        vatRateId: ukVatRates.standard20.id,
      });
      await treatments.reverseExpense(owner, coRev.id, {
        transactionId: revTx.id,
        evidenceHash: revTx.evidenceHash,
        approvalGeneration: 1,
        reason: "Reversing VAT expense",
      });
      await settings.saveCompanySettings(owner, coRev.id, {
        vatSettings: { registered: false, effectiveFrom: null },
      });
      await expect(
        settings.saveCompanySettings(owner, coRev.id, { businessProfile: nlBvProfile }),
      ).rejects.toMatchObject({ code: "conflict" });

      // Source 2: zero-rated issued invoice (tax_minor_units === 0, line still carries tax!)
      const coZeroInv = await makeDeregisteredGb("Zero VAT Invoice Switch Ltd");
      const zDraft = await invoices.createDraft(owner, coZeroInv.id, {
        customer: ukBuyer.name,
        buyer: ukBuyer,
        seller: ukSeller,
        description: "Zero-rated books",
        amount: "100.00",
        currency: "GBP",
        issueDate: "2026-04-10",
        dueDate: "2026-04-20",
        sections: [
          {
            id: "s1",
            title: "Books",
            lines: [
              {
                id: "l1",
                description: "Books",
                quantity: "1",
                unit: "unit",
                rate: "100.00",
                tax: {
                  rateId: ukVatRates.zero.id,
                  code: ukVatRates.zero.code,
                  name: ukVatRates.zero.name,
                  percentage: ukVatRates.zero.percentage,
                  treatment: ukVatRates.zero.treatment,
                },
              },
            ],
          },
        ],
      });
      await invoices.issue(owner, coZeroInv.id, zDraft.id, zDraft.version, zDraft.invoice);
      await settings.saveCompanySettings(owner, coZeroInv.id, {
        vatSettings: { registered: false, effectiveFrom: null },
      });
      await expect(
        settings.saveCompanySettings(owner, coZeroInv.id, { businessProfile: nlBvProfile }),
      ).rejects.toMatchObject({ code: "conflict" });

      // Source 3: personal expense with VAT
      const coPers = await makeDeregisteredGb("Personal VAT Switch Ltd");
      const persCat = (await settings.loadCategories(owner, coPers.id)).items[0];
      if (!persCat) throw new Error("Expected personal category");
      await personal.recordPersonalExpense(owner, coPers.id, {
        approvalId: randomUUID(),
        supplier: "Desk Shop",
        purpose: "Desk lamp",
        date: "2026-04-10",
        amount: { currency: "GBP", minorUnits: "6000" },
        category: persCat.id,
        categoryName: persCat.name,
        receiptId: null,
        vatRateId: ukVatRates.standard20.id,
      });
      await settings.saveCompanySettings(owner, coPers.id, {
        vatSettings: { registered: false, effectiveFrom: null },
      });
      await expect(
        settings.saveCompanySettings(owner, coPers.id, { businessProfile: nlBvProfile }),
      ).rejects.toMatchObject({ code: "conflict" });

      // Source 4: credit note with VAT (even on a company whose invoice row is matched by CN)
      const coCn = await makeDeregisteredGb("Credit Note VAT Switch Ltd");
      const cnDraft = await invoices.createDraft(owner, coCn.id, {
        customer: ukBuyer.name,
        buyer: ukBuyer,
        seller: ukSeller,
        description: "Credited services",
        amount: "120.00",
        currency: "GBP",
        issueDate: "2026-04-10",
        dueDate: "2026-04-20",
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
                  rateId: ukVatRates.standard20.id,
                  code: ukVatRates.standard20.code,
                  name: ukVatRates.standard20.name,
                  percentage: ukVatRates.standard20.percentage,
                  treatment: ukVatRates.standard20.treatment,
                },
              },
            ],
          },
        ],
      });
      const cnIssued = await invoices.issue(
        owner,
        coCn.id,
        cnDraft.id,
        cnDraft.version,
        cnDraft.invoice,
      );
      await invoices.issueCreditNote(owner, coCn.id, cnIssued.id, cnIssued.version, {
        issueDate: "2026-04-12",
        reason: "Full credit",
      });
      await settings.saveCompanySettings(owner, coCn.id, {
        vatSettings: { registered: false, effectiveFrom: null },
      });
      await expect(
        settings.saveCompanySettings(owner, coCn.id, { businessProfile: nlBvProfile }),
      ).rejects.toMatchObject({ code: "conflict" });
    });

    it("serialises concurrent categories-only and combined profile+categories settings saves without deadlocking", async () => {
      const company = await companies.createCompany(owner, "Lock Order Co", {
        countryCode: "GB",
        businessType: "uk-ltd",
      });
      const initial = await settings.loadCategories(owner, company.id);

      // Deterministic interleaving check: while a transaction holds company FOR UPDATE,
      // a categories-only save MUST block on company BEFORE touching company_category_settings.
      const holder = await database.connect();
      try {
        await holder.query("BEGIN");
        const holderPid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
          .rows[0]?.pid;
        if (!holderPid) throw new Error("Expected backend PID");
        await holder.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [company.id]);

        const customCat = {
          id: randomUUID(),
          name: "Concurrent Custom Category",
          description: "Testing lock order",
          group: "other" as const,
          archived: false,
        };
        const catSave = settings
          .saveCompanySettings(owner, company.id, {
            categories: { revision: initial.revision, items: [...initial.items, customCat] },
          })
          .then(
            (value) => ({ status: "fulfilled" as const, value }),
            (reason) => ({ status: "rejected" as const, reason }),
          );

        let blocked = false;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const waiters = await admin.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE pid <> $1 AND $1 = ANY(pg_blocking_pids(pid))",
            [holderPid],
          );
          if (waiters.rows.length > 0) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(blocked).toBe(true);
        // If categories-only save had locked company_category_settings first, NOWAIT here would fail!
        const settingsLock = await holder.query(
          "SELECT revision FROM company_category_settings WHERE company_id = $1 FOR UPDATE NOWAIT",
          [company.id],
        );
        expect(settingsLock.rows).toHaveLength(1);
        await holder.query("COMMIT");

        const result = await catSave;
        expect(result.status).toBe("fulfilled");
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
      }

      // Parallel race between categories-only save and combined profile+categories save never deadlocks (40P01).
      const latest = await settings.loadCategories(owner, company.id);
      const race = await Promise.allSettled([
        settings.saveCompanySettings(owner, company.id, {
          categories: {
            revision: latest.revision,
            items: [
              ...latest.items,
              {
                id: randomUUID(),
                name: "Race Cat A",
                description: "A",
                group: "other",
                archived: false,
              },
            ],
          },
        }),
        settings.saveCompanySettings(owner, company.id, {
          businessProfile: { countryCode: "GB", businessType: "uk-sole-trader" },
          categories: {
            revision: latest.revision,
            items: [
              ...latest.items,
              {
                id: randomUUID(),
                name: "Race Cat B",
                description: "B",
                group: "other",
                archived: false,
              },
            ],
          },
        }),
      ]);
      const fulfilled = race.filter((r) => r.status === "fulfilled");
      const rejected = race.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      if (rejected[0]?.status === "rejected") {
        expect(rejected[0].reason).toMatchObject({ code: "conflict" });
      }
    });

    it("persists immutable tax snapshots across reactivations, handles same-ID rate renames & recoverability changes, and enforces DB constraints and triggers", async () => {
      const company = await companies.createCompany(owner, "Tax Snapshot Ltd", {
        countryCode: "GB",
        businessType: "uk-ltd",
      });
      await settings.saveCompanySettings(owner, company.id, {
        vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
      });
      const activeCats = (await settings.loadCategories(owner, company.id)).items.filter(
        (c) => !c.archived,
      );
      const cat = activeCats[0];
      const cat2 = activeCats[1];
      if (!cat || !cat2) throw new Error("Expected at least two default categories");

      const csv = [
        HEADER,
        "2026-04-16,tx-rc,CARD_PAYMENT,COMPLETED,US Cloud,,Main GBP,GBP,-100.00,-100.00,GBP,-100.00,0.00,GBP,502.50,",
        "2026-04-15,tx-nonrec,CARD_PAYMENT,COMPLETED,Nonrec Same ID,,Main GBP,GBP,-60.00,-60.00,GBP,-60.00,0.00,GBP,602.50,",
        "2026-04-14,tx-renamed,CARD_PAYMENT,COMPLETED,Renamed Same ID,,Main GBP,GBP,-120.00,-120.00,GBP,-120.00,0.00,GBP,662.50,",
        "2026-04-13,tx-react-chg,CARD_PAYMENT,COMPLETED,Reactivate With Change,,Main GBP,GBP,-30.00,-30.00,GBP,-30.00,0.00,GBP,782.50,",
        "2026-04-12,tx-historic,CARD_PAYMENT,COMPLETED,Historic Rate Vendor,,Main GBP,GBP,-117.50,-117.50,GBP,-117.50,0.00,GBP,812.50,",
        "2026-04-10,tx-std,CARD_PAYMENT,COMPLETED,UK Cloud,,Main GBP,GBP,-120.00,-120.00,GBP,-120.00,0.00,GBP,930.00,",
      ].join("\n");
      const preview = await statements.preview(owner, company.id, csv);
      await statements.confirm(owner, company.id, csv, preview.fileHash);
      const txs = await statements.listTransactions(owner, company.id);
      const byId = (id: string) => {
        const found = txs.find((t) => t.transactionId === id);
        if (!found) throw new Error(`Missing tx ${id}`);
        return found;
      };

      // 1) Approve -> reverse -> reactivate WITHOUT VAT (no category change history branch)
      const txStd = byId("tx-std");
      await expenses.recordExpense(owner, company.id, {
        approvalId: randomUUID(),
        transactionId: txStd.id,
        evidenceHash: txStd.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
      });
      await treatments.reverseExpense(owner, company.id, {
        transactionId: txStd.id,
        evidenceHash: txStd.evidenceHash,
        approvalGeneration: 1,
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
      // Reapprove txStd WITHOUT VAT -> all 9 VAT snapshot columns become NULL cleanly!
      await expenses.recordExpense(owner, company.id, {
        approvalId: randomUUID(),
        transactionId: txStd.id,
        evidenceHash: txStd.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
      });
      const reactivatedNoVat = await database.query(
        `SELECT vat_rate_id, vat_rate_code, vat_treatment FROM statement_expense WHERE company_id = $1 AND transaction_id = $2`,
        [company.id, txStd.id],
      );
      expect(reactivatedNoVat.rows[0]).toEqual({
        vat_rate_id: null,
        vat_rate_code: null,
        vat_treatment: null,
      });

      // 2) Approve -> change category -> reverse -> reactivate WITH VAT (category change history branch)
      const txReactChg = byId("tx-react-chg");
      await expenses.recordExpense(owner, company.id, {
        approvalId: randomUUID(),
        transactionId: txReactChg.id,
        evidenceHash: txReactChg.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
      });
      await expenses.changeExpenseCategories(owner, company.id, {
        approvalId: randomUUID(),
        category: cat2.id,
        categoryName: cat2.name,
        transactions: [
          {
            transactionId: txReactChg.id,
            evidenceHash: txReactChg.evidenceHash,
            category: cat.id,
            categoryName: cat.name,
            categoryRevision: 0,
            approvalGeneration: 1,
          },
        ],
      });
      await treatments.reverseExpense(owner, company.id, {
        transactionId: txReactChg.id,
        evidenceHash: txReactChg.evidenceHash,
        approvalGeneration: 1,
        reason: "Reapprove with VAT after category change",
      });
      const reactivateApprovalId = randomUUID();
      await expenses.recordExpense(owner, company.id, {
        approvalId: reactivateApprovalId,
        transactionId: txReactChg.id,
        evidenceHash: txReactChg.evidenceHash,
        category: cat2.id,
        categoryName: cat2.name,
        vatRateId: ukVatRates.exempt.id,
      });
      // Identical retry of the reapproval after category-change reactivation MUST succeed idempotently!
      const retriedReactChg = await expenses.recordExpense(owner, company.id, {
        approvalId: reactivateApprovalId,
        transactionId: txReactChg.id,
        evidenceHash: txReactChg.evidenceHash,
        category: cat2.id,
        categoryName: cat2.name,
        vatRateId: ukVatRates.exempt.id,
      });
      expect(retriedReactChg.category).toBe(cat2.id);
      expect(retriedReactChg.vatRateId).toBe(ukVatRates.exempt.id);
      // Conflicting category retry must still reject with conflict
      await expect(
        expenses.recordExpense(owner, company.id, {
          approvalId: reactivateApprovalId,
          transactionId: txReactChg.id,
          evidenceHash: txReactChg.evidenceHash,
          category: cat.id,
          categoryName: cat.name,
          vatRateId: ukVatRates.exempt.id,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      const reactivatedExempt = await database.query(
        `SELECT vat_rate_id, vat_rate_code, vat_treatment, vat_recoverable
         FROM current_statement_expense WHERE company_id = $1 AND transaction_id = $2`,
        [company.id, txReactChg.id],
      );
      expect(reactivatedExempt.rows[0]).toEqual({
        vat_rate_id: "uk-exempt",
        vat_rate_code: "EXEMPT",
        vat_treatment: "exempt",
        vat_recoverable: false,
      });

      // 3) Reverse-charge purchase + personal expense (standard 20%) + same-ID renamed + same-ID non-recoverable
      const txRc = byId("tx-rc");
      await expenses.recordExpense(owner, company.id, {
        approvalId: randomUUID(),
        transactionId: txRc.id,
        evidenceHash: txRc.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.reverseCharge20.id,
      });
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

      // Same rate ID (`uk-std-20`) with (a) renamed display name and (b) recoverable = false in same period
      const txRenamed = byId("tx-renamed");
      await database.query(
        `INSERT INTO statement_expense (
           transaction_id, company_id, evidence_hash, category, currency, minor_units,
           expense_date, description, approved_by,
           vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
           vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
         ) VALUES (
           $1,$2,$3,$4,'GBP','12000','2026-04-14','Renamed Same ID',$5,
           'uk-std-20','10000','2000','0',
           'STD20','UK Standard VAT (20%)','20','standard',true
         )`,
        [txRenamed.id, company.id, txRenamed.evidenceHash, cat.id, owner],
      );
      const txNonrec = byId("tx-nonrec");
      await database.query(
        `INSERT INTO statement_expense (
           transaction_id, company_id, evidence_hash, category, currency, minor_units,
           expense_date, description, approved_by,
           vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
           vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
         ) VALUES (
           $1,$2,$3,$4,'GBP','6000','2026-04-15','Nonrec Same ID',$5,
           'uk-std-20','5000','1000','0',
           'STD20','Standard rate (20%)','20','standard',false
         )`,
        [txNonrec.id, company.id, txNonrec.evidenceHash, cat.id, owner],
      );

      // 4) Retired historical rate ("uk-std-17-5") on bank expense, issued invoice (synced structured cols), AND credit note
      const txHistoric = byId("tx-historic");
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

      const makeHistoricInvoice = async (rate: string) => {
        const draft = await invoices.createDraft(owner, company.id, {
          customer: ukBuyer.name,
          buyer: ukBuyer,
          seller: ukSeller,
          description: "Historic supply",
          amount: "0.00",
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
                  rate,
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
        return invoices.issue(owner, company.id, draft.id, draft.version, draft.invoice);
      };

      const issuedSale = await makeHistoricInvoice("200.00");
      await database.query(
        `UPDATE invoice
         SET terms = jsonb_set(
               jsonb_set(
                 jsonb_set(
                   terms,
                   '{sections,0,lines,0,tax}',
                   '{"rateId":"uk-std-17-5","code":"STD175","name":"Historic standard rate (17.5%)","percentage":"17.5","treatment":"standard"}'::jsonb
                 ),
                 '{amount}', '"235.00"'::jsonb
               ),
               '{taxAmount}', '"35.00"'::jsonb
             ),
             gross_minor_units = 23500,
             net_minor_units = 20000,
             tax_minor_units = 3500
         WHERE id = $1`,
        [issuedSale.id],
      );

      const issuedToCredit = await makeHistoricInvoice("100.00");
      await database.query(
        `UPDATE invoice
         SET terms = jsonb_set(
               jsonb_set(
                 jsonb_set(
                   terms,
                   '{sections,0,lines,0,tax}',
                   '{"rateId":"uk-std-17-5","code":"STD175","name":"Historic standard rate (17.5%)","percentage":"17.5","treatment":"standard"}'::jsonb
                 ),
                 '{amount}', '"117.50"'::jsonb
               ),
               '{taxAmount}', '"17.50"'::jsonb
             ),
             gross_minor_units = 11750,
             net_minor_units = 10000,
             tax_minor_units = 1750
         WHERE id = $1`,
        [issuedToCredit.id],
      );
      await invoices.issueCreditNote(owner, company.id, issuedToCredit.id, issuedToCredit.version, {
        issueDate: "2026-04-18",
        reason: "Retired-rate credit note test",
      });

      const vatReturn = await vatReturns.loadUkVatReturn(owner, company.id, {
        from: "2026-04-01",
        to: "2026-06-30",
      });
      // Box 1: £35.00 (sale 1) + £17.50 (sale 2) - £17.50 (credit note) + £20.00 (RC output) = £55.00
      // Box 4: £10.00 (personal 20%) + £20.00 (renamed uk-std-20) + £0.00 (non-recoverable uk-std-20)
      //        + £17.50 (retired 17.5%) + £20.00 (RC input) + £0.00 (exempt) = £67.50
      // Box 5: £12.50 reclaimable
      // Box 6: £200 + £100 - £100 + £100 (imported RC service) = £300
      // Box 7: £30 (exempt) + £100 (RC) + £50 (personal) + £100 (renamed) + £50 (nonrec) + £100 (historic) = £430
      expect(vatReturn.boxes.box1VatDueSales).toEqual({ currency: "GBP", minorUnits: "5500" });
      expect(vatReturn.boxes.box4VatReclaimedCurrPeriod).toEqual({
        currency: "GBP",
        minorUnits: "6750",
      });
      expect(vatReturn.boxes.box5NetVatDue).toEqual({ currency: "GBP", minorUnits: "1250" });
      expect(vatReturn.direction).toBe("reclaimable");
      expect(vatReturn.boxes.box6TotalValueSalesExVat).toBe("300");
      expect(vatReturn.boxes.box7TotalValuePurchasesExVat).toBe("430");
      // Audit rows retain original rate IDs (never leaking internal #v2 suffixes)
      expect(vatReturn.entries.some((e) => e.rateId.includes("#v"))).toBe(false);
      expect(vatReturn.entries.filter((e) => e.rateId === "uk-std-20")).toHaveLength(3);
      expect(vatReturn.entries.filter((e) => e.rateId === "uk-std-17-5")).toHaveLength(4);

      // 5) DB CHECK constraints & immutability triggers verified by exact constraint name across all 3 tables
      const ownerPartyId = (
        await database.query<{ id: string }>(
          "SELECT id FROM company_party WHERE company_id = $1 LIMIT 1",
          [company.id],
        )
      ).rows[0]?.id;
      await expect(
        database.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, recorded_by, party_id, approval_id, approval_hash, supplier, expense_date,
             currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units
           ) VALUES ($1,$2,$3,$3,$4,$5,'h','Vendor','2026-04-12','GBP',1200,$6,'Test','uk-std-20',1000,200,0)`,
          [randomUUID(), company.id, owner, ownerPartyId, randomUUID(), cat.id],
        ),
      ).rejects.toMatchObject({ constraint: "personal_expense_vat_fields_all_or_none" });

      await expect(
        database.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, recorded_by, party_id, approval_id, approval_hash, supplier, expense_date,
             currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
             vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
           ) VALUES ($1,$2,$3,$3,$4,$5,'h','Vendor','2026-04-12','GBP',1000,$6,'Test','uk-exempt',1000,0,0,'EXEMPT','Exempt','20','exempt',false)`,
          [randomUUID(), company.id, owner, ownerPartyId, randomUUID(), cat.id],
        ),
      ).rejects.toMatchObject({ constraint: "personal_expense_vat_zero_treatment_percentage" });

      await expect(
        database.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, recorded_by, party_id, approval_id, approval_hash, supplier, expense_date,
             currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
             vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
           ) VALUES ($1,$2,$3,$3,$4,$5,'h','Vendor','2026-04-12','GBP',1000,$6,'Test','uk-exempt',800,200,0,'EXEMPT','Exempt','0','exempt',false)`,
          [randomUUID(), company.id, owner, ownerPartyId, randomUUID(), cat.id],
        ),
      ).rejects.toMatchObject({ constraint: "personal_expense_vat_treatment_amounts_check" });

      await expect(
        database.query(
          `INSERT INTO statement_expense_reversal (
             id, company_id, transaction_id, previous_category, previous_category_name,
             evidence_hash, currency, minor_units, expense_date,
             originally_approved_by, originally_approved_at, reason, reversed_by,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units,
             vat_rate_code, vat_rate_name, vat_rate_percentage, vat_treatment, vat_recoverable
           ) VALUES (
             $1,$2,$3,$4,$5,$6,'GBP','1000','2026-04-12',$7,CURRENT_TIMESTAMP,'Bad','user',
             'uk-exempt','800','200','0','EXEMPT','Exempt','0','exempt',false
           )`,
          [randomUUID(), company.id, txStd.id, cat.id, cat.name, txStd.evidenceHash, owner],
        ),
      ).rejects.toMatchObject({
        constraint: "statement_expense_reversal_vat_treatment_amounts_check",
      });

      // Verify statement_expense constraint too (inactive reapproval with exempt + non-zero VAT)
      await treatments.reverseExpense(owner, company.id, {
        transactionId: txStd.id,
        evidenceHash: txStd.evidenceHash,
        approvalGeneration: 2,
        reason: "Prepare inactive row for statement_expense constraint check",
      });
      await expect(
        database.query(
          `UPDATE statement_expense
           SET active = true,
               approved_at = GREATEST(clock_timestamp(), approved_at + interval '1 microsecond'),
               vat_rate_id = 'uk-exempt', net_minor_units = '10000', vat_minor_units = '2000',
               reverse_charge_vat_minor_units = '0', vat_rate_code = 'EXEMPT',
               vat_rate_name = 'Exempt', vat_rate_percentage = '0',
               vat_treatment = 'exempt', vat_recoverable = false
           WHERE company_id = $1 AND transaction_id = $2`,
          [company.id, txStd.id],
        ),
      ).rejects.toMatchObject({
        constraint: "statement_expense_vat_treatment_amounts_check",
      });

      // Immutability triggers block in-place mutation AND unreversed deactivation
      await expect(
        database.query(
          "UPDATE statement_expense SET vat_rate_name = 'Tampered' WHERE company_id = $1 AND transaction_id = $2",
          [company.id, txHistoric.id],
        ),
      ).rejects.toThrow(/immutable/i);

      // Direct deactivation without recording a matching statement_expense_reversal is immediately rejected!
      await expect(
        database.query(
          "UPDATE statement_expense SET active = false WHERE company_id = $1 AND transaction_id = $2",
          [company.id, txHistoric.id],
        ),
      ).rejects.toThrow(/immutable reversal/i);
      // Nor can an older reversal authorise deactivating a subsequent approval without a fresh reversal
      await expenses.recordExpense(owner, company.id, {
        approvalId: randomUUID(),
        transactionId: txStd.id,
        evidenceHash: txStd.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
      });
      await expect(
        database.query(
          "UPDATE statement_expense SET active = false WHERE company_id = $1 AND transaction_id = $2",
          [company.id, txStd.id],
        ),
      ).rejects.toThrow(/immutable reversal/i);

      await expect(
        database.query("UPDATE personal_expense SET vat_recoverable = false WHERE id = $1", [
          personalExp.id,
        ]),
      ).rejects.toThrow(/immutable/i);
    });

    it("enforces role permissions across settings, treatments, and director loans for non-owner roles", async () => {
      const roleSchema = `role_perm_${randomUUID().replaceAll("-", "")}`;
      const roleDb = new Pool({
        connectionString: databaseUrl,
        options: `-c search_path=${roleSchema}`,
      });
      try {
        await admin.query(`CREATE SCHEMA ${roleSchema}`);
        await migrate(roleDb);
        const roleOwner = randomUUID();
        const roleViewer = randomUUID();
        await roleDb.query(
          'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
          [
            roleOwner,
            "Role Owner",
            "role-owner@example.test",
            roleViewer,
            "Role Viewer",
            "role-viewer@example.test",
          ],
        );
        const roleCompanies = companyStore(roleDb);
        const roleSettings = categoryStore(roleDb);
        const roleStatements = statementStore(roleDb);
        const roleTreatments = bankTreatmentStore(roleDb);
        const roleLoans = directorLoanStore(roleDb);

        const co = await roleCompanies.createCompany(roleOwner, "Role Guard Ltd", {
          countryCode: "GB",
          businessType: "uk-ltd",
        });
        await roleDb.query(
          "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'viewer')",
          [co.id, roleViewer],
        );
        const roleCsv = [
          HEADER,
          "2026-04-12,role-out,TRANSFER,COMPLETED,Tax Office,,Main GBP,GBP,-100.00,-100.00,GBP,-100.00,0.00,GBP,400.00,",
          "2026-04-10,role-in,TOPUP,COMPLETED,Director Advance,,Main GBP,GBP,500.00,500.00,GBP,500.00,0.00,GBP,500.00,",
        ].join("\n");
        const p = await roleStatements.preview(roleOwner, co.id, roleCsv);
        await roleStatements.confirm(roleOwner, co.id, roleCsv, p.fileHash);
        const txs = await roleStatements.listTransactions(roleOwner, co.id);
        const txIn = txs.find((t) => t.transactionId === "role-in");
        const txOut = txs.find((t) => t.transactionId === "role-out");
        if (!txIn || !txOut) throw new Error("Expected role test transactions");

        await expect(
          roleSettings.saveCompanySettings(roleViewer, co.id, {
            vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
          }),
        ).rejects.toMatchObject({ code: "validation" });

        await expect(
          roleTreatments.recordTreatment(roleViewer, co.id, {
            approvalId: randomUUID(),
            transactionId: txOut.id,
            evidenceHash: txOut.evidenceHash,
            kind: "tax-payment",
          }),
        ).rejects.toMatchObject({ code: "validation" });

        await expect(
          roleLoans.recordDirectorLoan(roleViewer, co.id, {
            transactionId: txIn.id,
            evidenceHash: txIn.evidenceHash,
            approvalId: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: "validation" });
      } finally {
        await roleDb.end();
        await admin.query(`DROP SCHEMA IF EXISTS ${roleSchema} CASCADE`);
      }
    }, 20_000);

    it("migrates legacy GB entities & multi-decimal rows on 0039 upgrade and aborts on unknown historical vat_rate_id", async () => {
      const runPre0039 = async (schemaName: string) => {
        const db = new Pool({
          connectionString: databaseUrl,
          options: `-c search_path=${schemaName}`,
        });
        await admin.query(`CREATE SCHEMA ${schemaName}`);
        await db.query(
          "CREATE TABLE ambial_migration(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)",
        );
        const directory = new URL("../migrations/", import.meta.url);
        for (const name of (await readdir(directory))
          .filter((file) => file.endsWith(".sql") && file < "0039")
          .sort()) {
          const sql = await readFile(new URL(name, directory), "utf8");
          await db.query(sql);
          await db.query("INSERT INTO ambial_migration(name, checksum) VALUES ($1, $2)", [
            name,
            createHash("sha256").update(sql).digest("hex"),
          ]);
        }
        return db;
      };

      // Case A: Clean upgrade with legacy GB IDs, taxed RC expense, untaxed expense, and JPY/KWD amounts
      const cleanSchema = `upgrade_0039_ok_${randomUUID().replaceAll("-", "")}`;
      const cleanDb = await runPre0039(cleanSchema);
      try {
        const u = randomUUID();
        await cleanDb.query(
          'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
          [u, "Legacy Owner", "legacy-0039-ok@example.test"],
        );
        const ltdId = randomUUID();
        const soleId = randomUUID();
        await cleanDb.query(
          `INSERT INTO company (id, name, country_code, business_type, vat_registered, vat_effective_from)
           VALUES
             ($1, 'Legacy Ltd', 'GB', 'limited-company', true, '2026-01-01'),
             ($2, 'Legacy Sole', 'GB', 'sole-trader', false, NULL)`,
          [ltdId, soleId],
        );
        await cleanDb.query(
          "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $3, 'owner'), ($2, $3, 'owner')",
          [ltdId, soleId, u],
        );
        const rcPeId = randomUUID();
        const jpyPeId = randomUUID();
        const kwdPeId = randomUUID();
        await cleanDb.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, approval_id, approval_hash, supplier, expense_date,
             currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units
           ) VALUES
             ($1,$4,$5,$6,'h1','US SaaS','2026-04-10','GBP',10000,'subscriptions','Cloud','uk-rc-20',10000,0,2000),
             ($2,$4,$5,$7,'h2','Tokyo Hotel','2026-04-11','JPY',15000,'travel','Trip',NULL,NULL,NULL,NULL),
             ($3,$4,$5,$8,'h3','Kuwait Vendor','2026-04-12','KWD',12000,'office','Supplies','uk-std-20',10000,2000,0)`,
          [rcPeId, jpyPeId, kwdPeId, ltdId, u, randomUUID(), randomUUID(), randomUUID()],
        );

        // Pre-0039 reversed bank expense whose reversal lost sub-millisecond precision via JS Date
        const preTxId = randomUUID();
        const preEvidenceObj = {
          account: "Main GBP",
          transactionId: "legacy-rev-tx",
          type: "CARD_PAYMENT",
          completedDate: "2026-04-10",
          description: "Legacy Vendor",
          reference: "",
          amount: { currency: "GBP", minorUnits: "-5000" },
          paymentAmount: { currency: "GBP", minorUnits: "-5000" },
          originalAmount: { currency: "GBP", minorUnits: "-5000" },
          fee: { currency: "GBP", minorUnits: "0" },
          balance: { currency: "GBP", minorUnits: "95000" },
          exchangeRate: null,
        };
        const preEvidenceHash = createHash("sha256")
          .update(JSON.stringify(preEvidenceObj))
          .digest("hex");
        await cleanDb.query(
          `INSERT INTO statement_transaction (
             id, company_id, provider, account, currency, source_id, completed_date,
             row_number, evidence, evidence_hash, source_file_hash, imported_by
           ) VALUES ($1,$2,'revolut','Main GBP','GBP','legacy-rev-tx','2026-04-10'::date,2,$3::jsonb,$4,'legacy-file',$5)`,
          [preTxId, ltdId, JSON.stringify({ rowNumber: 2, ...preEvidenceObj }), preEvidenceHash, u],
        );
        const preTx = { id: preTxId, evidenceHash: preEvidenceHash };
        await cleanDb.query(
          `INSERT INTO statement_expense (
             company_id, transaction_id, category, evidence_hash, currency, minor_units,
             expense_date, description, approved_by, approved_at, active
           ) VALUES ($1,$2,'office',$3,'GBP','5000','2026-04-10','Legacy Vendor',$4,'2026-04-10T12:00:00.123456Z'::timestamptz,false)`,
          [ltdId, preTx.id, preTx.evidenceHash, u],
        );
        await cleanDb.query(
          `INSERT INTO statement_expense_reversal (
             id, company_id, transaction_id, previous_category, previous_category_name,
             evidence_hash, currency, minor_units, expense_date,
             originally_approved_by, originally_approved_at, reason, reversed_by
           ) VALUES ($1,$2,$3,'office','Office & communications',$4,'GBP','5000','2026-04-10',$5,'2026-04-10T12:00:00.123000Z'::timestamptz,'Pre-0039 reversal',$5)`,
          [randomUUID(), ltdId, preTx.id, preTx.evidenceHash, u],
        );

        await migrate(cleanDb);

        // Legacy reversed expense with sub-millisecond drift aligns on 0039 and reapproves cleanly!
        const reapprovedLegacy = await expenseStore(cleanDb).recordExpense(u, ltdId, {
          approvalId: randomUUID(),
          transactionId: preTx.id,
          evidenceHash: preTx.evidenceHash,
          category: "office",
          categoryName: "Office & communications",
        });
        expect(reapprovedLegacy.category).toBe("office");

        const migratedCompanies = await cleanDb.query<{
          id: string;
          country_code: string;
          business_type: string;
        }>("SELECT id, country_code, business_type FROM company ORDER BY name");
        expect(migratedCompanies.rows).toEqual([
          { id: ltdId, country_code: "GB", business_type: "uk-ltd" },
          { id: soleId, country_code: "GB", business_type: "uk-sole-trader" },
        ]);

        const migratedPersonal = await cleanDb.query<{
          id: string;
          currency: string;
          minor_units: string;
          vat_rate_id: string | null;
          vat_rate_code: string | null;
          vat_treatment: string | null;
          vat_recoverable: boolean | null;
        }>(
          `SELECT id, currency, minor_units::text, vat_rate_id, vat_rate_code, vat_treatment, vat_recoverable
           FROM personal_expense ORDER BY expense_date`,
        );
        expect(migratedPersonal.rows).toEqual([
          {
            id: rcPeId,
            currency: "GBP",
            minor_units: "10000",
            vat_rate_id: "uk-rc-20",
            vat_rate_code: "RC20",
            vat_treatment: "reverse-charge",
            vat_recoverable: true,
          },
          {
            id: jpyPeId,
            currency: "JPY",
            minor_units: "15000",
            vat_rate_id: null,
            vat_rate_code: null,
            vat_treatment: null,
            vat_recoverable: null,
          },
          {
            id: kwdPeId,
            currency: "KWD",
            minor_units: "12000",
            vat_rate_id: "uk-std-20",
            vat_rate_code: "STD20",
            vat_treatment: "standard",
            vat_recoverable: true,
          },
        ]);
      } finally {
        await cleanDb.end();
        await admin.query(`DROP SCHEMA IF EXISTS ${cleanSchema} CASCADE`);
      }

      // Case B: Pre-0039 database with an unknown historical vat_rate_id MUST abort cleanly with diagnostic
      const dirtySchema = `upgrade_0039_bad_${randomUUID().replaceAll("-", "")}`;
      const dirtyDb = await runPre0039(dirtySchema);
      try {
        const u = randomUUID();
        const coId = randomUUID();
        await dirtyDb.query(
          'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
          [u, "Dirty Owner", "legacy-0039-bad@example.test"],
        );
        await dirtyDb.query(
          `INSERT INTO company (id, name, country_code, business_type, vat_registered, vat_effective_from)
           VALUES ($1, 'Dirty Ltd', 'GB', 'limited-company', true, '2026-01-01')`,
          [coId],
        );
        await dirtyDb.query(
          "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
          [coId, u],
        );
        await dirtyDb.query(
          `INSERT INTO personal_expense (
             id, company_id, paid_by, approval_id, approval_hash, supplier, expense_date,
             currency, minor_units, category, purpose,
             vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units
           ) VALUES ($1,$2,$3,$4,'h1','Legacy Vendor','2026-04-10','GBP',11750,'office','Old','uk-std-17-5',10000,1750,0)`,
          [randomUUID(), coId, u, randomUUID()],
        );

        await expect(migrate(dirtyDb)).rejects.toThrow(/personal_expense \(uk-std-17-5\)/);
      } finally {
        await dirtyDb.end();
        await admin.query(`DROP SCHEMA IF EXISTS ${dirtySchema} CASCADE`);
      }
    }, 20_000);
  },
);
