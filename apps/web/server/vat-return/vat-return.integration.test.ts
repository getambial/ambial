import { randomUUID } from "node:crypto";
import type { FxRateInput } from "@ambial/core/fx";
import type { InvoiceTerms } from "@ambial/core/invoices";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ukVatRates } from "@ambial/countries/gb";
import { toInvoiceLineTax } from "../../lib/vat";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { invoiceStore } from "../invoice-store";
import { paymentStore } from "../payments/store";
import { personalExpenseStore } from "../personal-expenses/store";
import { reportingStore } from "../reporting/store";
import { vatReturnStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbProfile = { countryCode: "GB", businessType: "uk-ltd" } as const;

const ukSeller = {
  name: "Synthetic UK Ltd",
  addressLine1: "10 Example Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
  email: "billing@example.test",
  companyNumber: "12345678",
  vatNumber: "GB364698938",
};

const ukBuyer = {
  id: "buyer-uk",
  name: "UK Client Ltd",
  addressLine1: "20 High Street",
  addressLine2: "",
  city: "Manchester",
  postalCode: "M1 1AE",
  country: "United Kingdom",
  email: "ap@ukclient.test",
};

const frBuyer = {
  id: "buyer-fr",
  name: "Paris Client SAS",
  addressLine1: "15 Rue de Rivoli",
  addressLine2: "",
  city: "Paris",
  postalCode: "75001",
  country: "France",
  email: "ap@paris.test",
};

describe.skipIf(!databaseUrl)("UK VAT settings, invoices, expenses, and HMRC VAT Return", () => {
  const schema = `vat_return_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const settings = categoryStore(database);
  const invoices = invoiceStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const payments = paymentStore(database);
  const personal = personalExpenseStore(database);
  const ecbStub = async (): Promise<FxRateInput[]> => [
    {
      date: "2026-04-14",
      from: "EUR",
      to: "GBP",
      rate: "0.85",
      source: "https://example.test/ecb",
    },
    {
      date: "2026-04-14",
      from: "EUR",
      to: "USD",
      rate: "1.25",
      source: "https://example.test/ecb",
    },
    {
      date: "2026-04-14",
      from: "EUR",
      to: "JPY",
      rate: "170",
      source: "https://example.test/ecb",
    },
  ];
  const reporting = reportingStore(database, ecbStub);
  const balanceSheet = balanceSheetStore(database, ecbStub);
  const vatReturns = vatReturnStore(database, ecbStub);
  const user = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Founder", "founder@example.test", outsider, "Outsider", "outsider@example.test"],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("enforces country-pack VAT settings and rejects forged invoice/expense VAT rates", async () => {
    const unconfirmed = await companies.createCompany(user, "Unconfirmed Ltd");
    await expect(
      settings.saveCompanySettings(user, unconfirmed.id, {
        vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const confirmed = await companies.createCompany(user, "GB Ltd", gbProfile);
    const saved = await settings.saveCompanySettings(user, confirmed.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    });
    expect(saved.vatSettings).toEqual({ registered: true, effectiveFrom: "2026-04-01" });
    expect((await companies.getCompany(user, confirmed.id))?.vatSettings).toEqual({
      registered: true,
      effectiveFrom: "2026-04-01",
    });

    // Disabling VAT clears effectiveFrom; DB constraint rejects non-null effectiveFrom when unregistered
    await settings.saveCompanySettings(user, confirmed.id, {
      vatSettings: { registered: false, effectiveFrom: null },
    });
    expect((await companies.getCompany(user, confirmed.id))?.vatSettings).toEqual({
      registered: false,
      effectiveFrom: null,
    });
    await expect(
      database.query(
        "UPDATE company SET vat_registered = false, vat_effective_from = '2026-04-01' WHERE id = $1",
        [confirmed.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Forged percentage on uk-std-20 must be rejected on server
    await expect(
      invoices.createDraft(user, confirmed.id, {
        customer: ukBuyer.name,
        buyer: ukBuyer,
        seller: ukSeller,
        description: "Forged rate",
        amount: "0.00",
        currency: "GBP",
        issueDate: "2026-04-10",
        dueDate: "2026-04-24",
        sections: [
          {
            id: "s1",
            title: "Services",
            lines: [
              {
                id: "l1",
                description: "Work",
                quantity: "1",
                unit: "",
                rate: "100.00",
                tax: {
                  ...toInvoiceLineTax(ukVatRates.standard20),
                  percentage: "15",
                },
              },
            ],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("reconciles HMRC Boxes 1-9, P&L net totals, and Balance Sheet VAT payable across a full UK quarter", async () => {
    const company = await companies.createCompany(user, "Full VAT Quarter Ltd", gbProfile);
    await settings.saveCompanySettings(user, company.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
      seller: ukSeller,
    });
    const categories = await settings.loadCategories(user, company.id);
    const softwareCat = categories.items.find((c) => c.id === "subscriptions");
    const officeCat = categories.items.find((c) => c.id === "office");
    if (!softwareCat || !officeCat) throw new Error("Missing default categories");

    // 1. Standard 20% GBP invoice: £1,000 net + £200 VAT = £1,200 gross
    const gbpTerms: InvoiceTerms = {
      customer: ukBuyer.name,
      buyer: ukBuyer,
      seller: ukSeller,
      description: "UK consulting",
      amount: "0.00",
      currency: "GBP",
      issueDate: "2026-04-10",
      dueDate: "2026-04-24",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Consulting",
              quantity: "1",
              unit: "project",
              rate: "1000.00",
              tax: toInvoiceLineTax(ukVatRates.standard20),
            },
          ],
        },
      ],
    };
    const gbpDraft = await invoices.createDraft(user, company.id, gbpTerms);
    expect(gbpDraft.invoice.netAmount).toBe("1000.00");
    expect(gbpDraft.invoice.taxAmount).toBe("200.00");
    expect(gbpDraft.invoice.amount).toBe("1200.00");
    const gbpIssued = await invoices.issue(
      user,
      company.id,
      gbpDraft.id,
      gbpDraft.version,
      gbpDraft.invoice,
    );

    // 2. Voided GBP invoice (£500 net + £100 VAT): must be excluded from VAT return, P&L, and Balance Sheet
    const voidDraft = await invoices.createDraft(user, company.id, {
      ...gbpTerms,
      description: "Voided work",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Cancelled",
              quantity: "1",
              unit: "",
              rate: "500.00",
              tax: toInvoiceLineTax(ukVatRates.standard20),
            },
          ],
        },
      ],
    });
    const voidIssued = await invoices.issue(
      user,
      company.id,
      voidDraft.id,
      voidDraft.version,
      voidDraft.invoice,
    );
    await invoices.voidInvoice(user, company.id, voidIssued.id, voidIssued.version, "Duplicate");

    // 3. Revolut GBP statement: £1,200 invoice payment, £120 UK supplier (20% VAT), £100 US SaaS (20% reverse charge)
    const csv = [
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
      "2026-04-20,tx-us-saas,CARD_PAYMENT,COMPLETED,US Cloud SaaS,,GBP wallet,GBP,-100.00,-100.00,GBP,-100.00,0.00,GBP,980.00,",
      "2026-04-18,tx-uk-sup,CARD_PAYMENT,COMPLETED,UK Stationery Ltd,,GBP wallet,GBP,-120.00,-120.00,GBP,-120.00,0.00,GBP,1080.00,",
      `2026-04-12,tx-inv-pay,TOPUP,COMPLETED,UK Client Ltd,${gbpIssued.number},GBP wallet,GBP,1200.00,1200.00,GBP,1200.00,0.00,GBP,1200.00,`,
    ].join("\n");
    const preview = await statements.preview(user, company.id, csv);
    await statements.confirm(user, company.id, csv, preview.fileHash);
    const txs = await statements.listTransactions(user, company.id);
    const payTx = txs.find((row) => row.description === "UK Client Ltd");
    const ukSupTx = txs.find((row) => row.description === "UK Stationery Ltd");
    const usSaasTx = txs.find((row) => row.description === "US Cloud SaaS");
    if (!payTx || !ukSupTx || !usSaasTx) throw new Error("Missing imported transactions");

    await payments.matchPayment(user, company.id, {
      approvalId: randomUUID(),
      transactionId: payTx.id,
      evidenceHash: payTx.evidenceHash,
      invoiceId: gbpIssued.id,
      invoiceVersion: gbpIssued.version,
    });
    await expenses.recordExpense(user, company.id, {
      approvalId: randomUUID(),
      transactionId: ukSupTx.id,
      evidenceHash: ukSupTx.evidenceHash,
      category: officeCat.id,
      categoryName: officeCat.name,
      vatRateId: ukVatRates.standard20.id,
    });
    await expenses.recordExpense(user, company.id, {
      approvalId: randomUUID(),
      transactionId: usSaasTx.id,
      evidenceHash: usSaasTx.evidenceHash,
      category: softwareCat.id,
      categoryName: softwareCat.name,
      vatRateId: ukVatRates.reverseCharge20.id,
    });

    // 4. Personal expense £60 gross (£50 net + £10 VAT) + one reversed personal expense (excluded)
    await personal.recordPersonalExpense(user, company.id, {
      approvalId: randomUUID(),
      supplier: "UK Hardware Shop",
      date: "2026-04-22",
      amount: { currency: "GBP", minorUnits: "6000" },
      category: officeCat.id,
      categoryName: officeCat.name,
      purpose: "Desk cable",
      receiptId: null,
      vatRateId: ukVatRates.standard20.id,
    });
    const toReverse = await personal.recordPersonalExpense(user, company.id, {
      approvalId: randomUUID(),
      supplier: "Returned Item",
      date: "2026-04-23",
      amount: { currency: "GBP", minorUnits: "12000" },
      category: officeCat.id,
      categoryName: officeCat.name,
      purpose: "Returned",
      receiptId: null,
      vatRateId: ukVatRates.standard20.id,
    });
    await personal.reversePersonalExpense(user, company.id, {
      expenseId: toReverse.id,
      amount: toReverse.amount,
      reason: "Returned to shop",
    });

    // Verify single-currency GBP Balance Sheet BEFORE adding EUR invoice:
    // Cash: £1,200 - £120 - £100 = £980 (98000)
    // Director payable: £60 (6000)
    // VAT payable: £200 - £20 - £10 = £170 (17000)
    // Earnings: £1,000 - £100 - £100 - £50 = £750 (75000)
    // Assets (98000) === Liabilities (6000 + 17000) + Equity (75000) = 98000!
    const sheet = await balanceSheet.loadBalanceSheet(user, company.id, "2026-06-30");
    expect(sheet.issues).toEqual([]);
    expect(Object.fromEntries(sheet.lines.map((l) => [l.account, l.amount.minorUnits]))).toEqual({
      cash: "98000",
      receivables: "0",
      "director-payable": "6000",
      "tax-payable": "17000",
      earnings: "75000",
    });

    // Verify P&L reports net income (£1,000) and net expenses (£250) -> profit £750
    const pnl = await reporting.loadProfitAndLoss(user, company.id, {
      from: "2026-04-01",
      to: "2026-06-30",
    });
    const gbpPerf = pnl.performance.find((p) => p.currency === "GBP");
    expect(gbpPerf).toEqual({
      currency: "GBP",
      income: { currency: "GBP", minorUnits: "100000" },
      expenses: { currency: "GBP", minorUnits: "25000" },
      profit: { currency: "GBP", minorUnits: "75000" },
    });

    // 5. Add a Notice 741A B2B exported service EUR invoice (€500 -> £425 at 0.85 ECB rate -> Box 6!)
    const eurDraft = await invoices.createDraft(user, company.id, {
      customer: frBuyer.name,
      buyer: frBuyer,
      seller: ukSeller,
      description: "EU B2B consulting",
      amount: "0.00",
      currency: "EUR",
      issueDate: "2026-04-15",
      dueDate: "2026-04-29",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Advisory",
              quantity: "1",
              unit: "",
              rate: "500.00",
              tax: toInvoiceLineTax(ukVatRates.outsideScope),
            },
          ],
        },
      ],
    });
    await invoices.issue(user, company.id, eurDraft.id, eurDraft.version, eurDraft.invoice);

    // 6. Add an unrated GBP invoice to verify unratedItems reporting
    const unratedDraft = await invoices.createDraft(user, company.id, {
      customer: ukBuyer.name,
      buyer: ukBuyer,
      seller: ukSeller,
      description: "Unrated legacy draft",
      amount: "0.00",
      currency: "GBP",
      issueDate: "2026-04-25",
      dueDate: "2026-05-09",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [{ id: "l1", description: "Misc", quantity: "1", unit: "", rate: "50.00" }],
        },
      ],
    });
    await invoices.issue(
      user,
      company.id,
      unratedDraft.id,
      unratedDraft.version,
      unratedDraft.invoice,
    );

    const vatReturn = await vatReturns.loadUkVatReturn(user, company.id, {
      from: "2026-04-01",
      to: "2026-06-30",
    });

    expect(vatReturn.vatRegistered).toBe(true);
    expect(vatReturn.direction).toBe("payable");
    expect(vatReturn.boxes).toEqual({
      box1VatDueSales: { currency: "GBP", minorUnits: "22000" }, // £200 UK sale + £20 RC output
      box2VatDueAcquisitions: { currency: "GBP", minorUnits: "0" },
      box3TotalVatDue: { currency: "GBP", minorUnits: "22000" },
      box4VatReclaimedCurrPeriod: { currency: "GBP", minorUnits: "5000" }, // £20 UK bank + £20 RC input + £10 personal
      box5NetVatDue: { currency: "GBP", minorUnits: "17000" }, // £170 payable (matches Balance Sheet!)
      box6TotalValueSalesExVat: "1525", // £1,000 UK + £425 FR B2B export + £100 RC imported services
      box7TotalValuePurchasesExVat: "250", // £100 UK + £100 US SaaS + £50 personal
      box8TotalValueGoodsSuppliedExVat: "0",
      box9TotalAcquisitionsExVat: "0",
    });
    expect(vatReturn.entries).toHaveLength(5);
    expect(vatReturn.entries.find((e) => e.b2bExportedService)?.netGbp.minorUnits).toBe("42500");
    expect(vatReturn.unratedItems).toHaveLength(1);
    expect(vatReturn.unratedItems[0]?.sourceKind).toBe("invoice");
    expect(vatReturn.missingFxItems).toEqual([]);

    // Outsider cannot read the company's VAT return
    await expect(
      vatReturns.loadUkVatReturn(outsider, company.id, { from: "2026-04-01", to: "2026-06-30" }),
    ).rejects.toMatchObject({ code: "not-found" });

    // Missing FX rate surfaces cleanly when ECB has no rate for an entry's date
    const noFxStore = vatReturnStore(database, async () => []);
    const missingFxReport = await noFxStore.loadUkVatReturn(user, company.id, {
      from: "2026-04-01",
      to: "2026-06-30",
    });
    expect(missingFxReport.missingFxItems).toHaveLength(1);
    expect(missingFxReport.missingFxItems[0]?.currency).toBe("EUR");
    expect(missingFxReport.boxes.box6TotalValueSalesExVat).toBe("1100");
  });

  it("keeps UK VAT return pinned to GBP regardless of company reporting currency, triangulates USD and JPY via EUR, and flags non-ECB KWD", async () => {
    const chfCompany = await companies.createCompany(user, "Swiss Reporting UK Ltd", gbProfile, {
      reportingCurrency: "CHF",
    });
    await settings.saveCompanySettings(user, chfCompany.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
    });

    const stdRate = ukVatRates.standard20;
    const oosRate = ukVatRates.outsideScope;

    // 1) USD invoice: USD 125.00 net + 20% VAT (USD 25.00) on 2026-04-15
    //    Via EUR pivot (1 EUR = 1.25 USD, 1 EUR = 0.85 GBP): USD 125 = EUR 100 = GBP 85.00 net, GBP 17.00 VAT
    const usdDraft = await invoices.createDraft(user, chfCompany.id, {
      customer: ukBuyer.name,
      buyer: ukBuyer,
      seller: ukSeller,
      description: "US dollar retainer",
      amount: "150.00",
      currency: "USD",
      issueDate: "2026-04-15",
      dueDate: "2026-05-15",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Retainer",
              quantity: "1",
              unit: "month",
              rate: "125.00",
              tax: toInvoiceLineTax(stdRate),
            },
          ],
        },
      ],
    });
    const issuedUsd = await invoices.issue(
      user,
      chfCompany.id,
      usdDraft.id,
      usdDraft.version,
      usdDraft.invoice,
    );

    // 1b) Credit note against a second USD invoice + USD personal expense to verify FX triangulation
    //     on credit notes and expenses as well as sales invoices.
    const usdToCreditDraft = await invoices.createDraft(user, chfCompany.id, {
      customer: ukBuyer.name,
      buyer: ukBuyer,
      seller: ukSeller,
      description: "US dollar overbill",
      amount: "150.00",
      currency: "USD",
      issueDate: "2026-04-15",
      dueDate: "2026-05-15",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Overbill",
              quantity: "1",
              unit: "month",
              rate: "125.00",
              tax: toInvoiceLineTax(stdRate),
            },
          ],
        },
      ],
    });
    const issuedUsdToCredit = await invoices.issue(
      user,
      chfCompany.id,
      usdToCreditDraft.id,
      usdToCreditDraft.version,
      usdToCreditDraft.invoice,
    );
    await invoices.issueCreditNote(
      user,
      chfCompany.id,
      issuedUsdToCredit.id,
      issuedUsdToCredit.version,
      {
        issueDate: "2026-04-15",
        reason: "Duplicate billing correction",
      },
    );
    expect(issuedUsd.id).toBeTruthy();

    // USD personal expense: USD 150.00 gross (USD 125.00 net + USD 25.00 VAT = GBP 85.00 net + GBP 17.00 VAT)
    const cats = (await settings.loadCategories(user, chfCompany.id)).items.filter(
      (c) => !c.archived,
    );
    const cat = cats[0];
    if (!cat) throw new Error("Expected category");
    await personal.recordPersonalExpense(user, chfCompany.id, {
      approvalId: randomUUID(),
      supplier: "US Equipment Co",
      purpose: "Monitor",
      date: "2026-04-15",
      amount: { currency: "USD", minorUnits: "15000" },
      category: cat.id,
      categoryName: cat.name,
      receiptId: null,
      vatRateId: stdRate.id,
    });

    // 2) JPY B2B exported invoice: JPY 17,000 net (outside scope to FR client) on 2026-04-15
    //    Via EUR pivot (1 EUR = 170 JPY, 1 EUR = 0.85 GBP): JPY 17,000 = EUR 100 = GBP 85.00 net (Box 6)
    const jpyDraft = await invoices.createDraft(user, chfCompany.id, {
      customer: frBuyer.name,
      buyer: frBuyer,
      seller: ukSeller,
      description: "Tokyo consulting",
      amount: "17000",
      currency: "JPY",
      issueDate: "2026-04-15",
      dueDate: "2026-05-15",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Consulting",
              quantity: "1",
              unit: "project",
              rate: "17000",
              tax: toInvoiceLineTax(oosRate),
            },
          ],
        },
      ],
    });
    await invoices.issue(user, chfCompany.id, jpyDraft.id, jpyDraft.version, jpyDraft.invoice);

    // 3) KWD invoice (not published by ECB): must appear cleanly in missingFxItems
    const kwdDraft = await invoices.createDraft(user, chfCompany.id, {
      customer: ukBuyer.name,
      buyer: ukBuyer,
      seller: ukSeller,
      description: "Kuwait retainer",
      amount: "120.000",
      currency: "KWD",
      issueDate: "2026-04-15",
      dueDate: "2026-05-15",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Retainer",
              quantity: "1",
              unit: "month",
              rate: "100.000",
              tax: toInvoiceLineTax(stdRate),
            },
          ],
        },
      ],
    });
    const issuedKwd = await invoices.issue(
      user,
      chfCompany.id,
      kwdDraft.id,
      kwdDraft.version,
      kwdDraft.invoice,
    );

    const vatReturn = await vatReturns.loadUkVatReturn(user, chfCompany.id, {
      from: "2026-04-01",
      to: "2026-06-30",
    });

    // Boxes stay in GBP:
    //   Box 1 = £17.00 (USD invoice) + £17.00 (second USD invoice) - £17.00 (USD credit note) = £17.00
    //   Box 4 = £17.00 (USD personal expense) -> Box 5 = £0.00
    //   Box 6 = £85 + £85 - £85 + £85 (JPY B2B export) = £170; Box 7 = £85
    expect(vatReturn.boxes.box1VatDueSales).toEqual({ currency: "GBP", minorUnits: "1700" });
    expect(vatReturn.boxes.box4VatReclaimedCurrPeriod).toEqual({
      currency: "GBP",
      minorUnits: "1700",
    });
    expect(vatReturn.boxes.box5NetVatDue).toEqual({ currency: "GBP", minorUnits: "0" });
    expect(vatReturn.boxes.box6TotalValueSalesExVat).toBe("170");
    expect(vatReturn.boxes.box7TotalValuePurchasesExVat).toBe("85");
    expect(vatReturn.entries).toHaveLength(5);
    expect(vatReturn.missingFxItems).toEqual([
      {
        sourceKind: "invoice",
        id: issuedKwd.id,
        label: issuedKwd.number,
        date: "2026-04-15",
        currency: "KWD",
      },
    ]);

    // KWD-only VAT period must not trigger futile ECB fetches while still reporting KWD in missingFxItems
    const kwdOnlyCompany = await companies.createCompany(user, "KWD Only Ltd", gbProfile);
    await settings.saveCompanySettings(user, kwdOnlyCompany.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
    });
    const kwdOnlyDraft = await invoices.createDraft(user, kwdOnlyCompany.id, {
      customer: ukBuyer.name,
      buyer: ukBuyer,
      seller: ukSeller,
      description: "Kuwait advisory",
      amount: "120.000",
      currency: "KWD",
      issueDate: "2026-04-15",
      dueDate: "2026-05-15",
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Advisory",
              quantity: "1",
              unit: "month",
              rate: "100.000",
              tax: toInvoiceLineTax(stdRate),
            },
          ],
        },
      ],
    });
    await invoices.issue(
      user,
      kwdOnlyCompany.id,
      kwdOnlyDraft.id,
      kwdOnlyDraft.version,
      kwdOnlyDraft.invoice,
    );
    const spyRates = vi.fn(async () => []);
    const kwdOnlyReport = await vatReturnStore(database, spyRates).loadUkVatReturn(
      user,
      kwdOnlyCompany.id,
      { from: "2026-04-01", to: "2026-06-30" },
    );
    expect(spyRates).not.toHaveBeenCalled();
    expect(kwdOnlyReport.missingFxItems).toHaveLength(1);
    expect(kwdOnlyReport.missingFxItems[0]?.currency).toBe("KWD");
  });
});
