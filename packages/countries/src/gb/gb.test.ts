import { createCountryPackRegistry } from "@ambial/core/country";
import {
  balanceSheet,
  createClosingEntry,
  createJournalEntry,
  incomeStatement,
  trialBalance,
} from "@ambial/core/ledger";
import { moneyDecimal, parseMoney } from "@ambial/core/money";
import { calculateLineTax } from "@ambial/core/tax";
import { describe, expect, it } from "vitest";
import { allCountryPacks, createDefaultCountryPackRegistry } from "../index.ts";
import {
  UkVatValidationError,
  calculateUkVatReturn,
  gbCountryPack,
  normalizeUkBankAccountNumber,
  normalizeUkCompanyNumber,
  normalizeUkPostcode,
  normalizeUkSortCode,
  normalizeUkUtr,
  normalizeUkVatNumber,
  ukLtdAccounts,
  ukLtdChartOfAccounts,
  ukSoleTraderAccounts,
  ukSoleTraderChartOfAccounts,
  ukVatRates,
  validateUkBankAccountNumber,
  validateUkCompanyNumber,
  validateUkPostcode,
  validateUkSortCode,
  validateUkUtr,
  validateUkVatNumber,
} from "./index.ts";

function expectUkVatCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(UkVatValidationError);
    expect((error as UkVatValidationError).code).toBe(code);
    return;
  }
  throw new Error(`Expected UkVatValidationError(${code})`);
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

describe("gbCountryPack and default UK charts of accounts", () => {
  it("registers cleanly in CountryPackRegistry and exposes scoped UK field specs", () => {
    const registry = createCountryPackRegistry([gbCountryPack]);
    expect(registry.get("GB")?.defaultCurrency).toBe("GBP");
    expect(registry.get("GB")?.defaultFiscalYearEnd).toEqual({ month: 3, day: 31 });
    expect(registry.getDefaultFiscalYearEnd("GB", "uk-ltd")).toEqual({ month: 3, day: 31 });
    expect(registry.getDefaultFiscalYearEnd("GB", "uk-sole-trader")).toEqual({ month: 4, day: 5 });
    expect(registry.get("GB")?.taxSystem).toBe("vat");
    expect(registry.hasModule("GB", "gb:vat-return")).toBe(true);
    const ukLtdEntity = must(
      registry.get("GB")?.entityTypes.find((e) => e.id === "uk-ltd"),
      "uk-ltd entity",
    );
    const ukSoleTraderEntity = must(
      registry.get("GB")?.entityTypes.find((e) => e.id === "uk-sole-trader"),
      "uk-sole-trader entity",
    );
    expect(ukLtdEntity.capabilities).toEqual({
      directorLoan: true,
      dividends: true,
      ownerEquity: false,
    });
    expect(ukSoleTraderEntity.capabilities).toEqual({
      directorLoan: false,
      dividends: false,
      ownerEquity: true,
    });
    // Declared entity capabilities must agree with each entity's default chart of accounts.
    const ltdChart = ukLtdEntity.defaultChartOfAccounts();
    expect(ltdChart.has("director-loan")).toBe(ukLtdEntity.capabilities.directorLoan);
    expect(ltdChart.has("dividends")).toBe(ukLtdEntity.capabilities.dividends);
    expect(ltdChart.has("owner-drawings")).toBe(ukLtdEntity.capabilities.ownerEquity);
    const soleTraderChart = ukSoleTraderEntity.defaultChartOfAccounts();
    expect(soleTraderChart.has("director-loan")).toBe(ukSoleTraderEntity.capabilities.directorLoan);
    expect(soleTraderChart.has("dividends")).toBe(ukSoleTraderEntity.capabilities.dividends);
    expect(soleTraderChart.has("owner-drawings")).toBe(ukSoleTraderEntity.capabilities.ownerEquity);
    expect(allCountryPacks.map((p) => p.countryCode)).toEqual(["GB"]);
    expect(createDefaultCountryPackRegistry().get("GB")?.countryCode).toBe("GB");
    expect(registry.getFields("GB", "company").map((f) => f.id)).toEqual([
      "company-number",
      "vat-number",
      "utr",
    ]);
    expect(registry.getFields("GB", "party-address").map((f) => f.id)).toEqual(["postcode"]);
    expect(registry.getFields("GB", "bank-account").map((f) => f.id)).toEqual([
      "sort-code",
      "account-number",
    ]);
  });

  it("supports a full UK Ltd accounting year with contra-accounts through year-end close", () => {
    const chart = ukLtdChartOfAccounts();
    const entries = [
      createJournalEntry(chart, {
        id: "ltd-1",
        date: "2026-04-01",
        description: "Share capital issued",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("100.00", "GBP") },
          { accountId: "share-capital", direction: "credit", amount: parseMoney("100.00", "GBP") },
        ],
      }),
      createJournalEntry(chart, {
        id: "ltd-2",
        date: "2026-04-10",
        description: "Purchase laptop",
        lines: [
          {
            accountId: "computer-equipment",
            direction: "debit",
            amount: parseMoney("1200.00", "GBP"),
          },
          { accountId: "director-loan", direction: "credit", amount: parseMoney("1200.00", "GBP") },
        ],
      }),
      createJournalEntry(chart, {
        id: "ltd-3",
        date: "2026-05-01",
        description: "Consulting invoice with early-payment discount",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("4900.00", "GBP") },
          {
            accountId: "sales-discounts",
            direction: "debit",
            amount: parseMoney("100.00", "GBP"),
          },
          { accountId: "sales", direction: "credit", amount: parseMoney("5000.00", "GBP") },
        ],
      }),
      createJournalEntry(chart, {
        id: "ltd-4",
        date: "2027-03-31",
        description: "Annual depreciation",
        lines: [
          { accountId: "depreciation", direction: "debit", amount: parseMoney("400.00", "GBP") },
          {
            accountId: "accumulated-depreciation",
            direction: "credit",
            amount: parseMoney("400.00", "GBP"),
          },
        ],
      }),
      createJournalEntry(chart, {
        id: "ltd-5",
        date: "2027-03-31",
        description: "Interim dividend",
        lines: [
          { accountId: "dividends", direction: "debit", amount: parseMoney("1000.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("1000.00", "GBP") },
        ],
      }),
    ];

    expect(trialBalance(chart, entries, "2027-03-31").byCurrency[0]?.balanced).toBe(true);
    const pnl = must(
      incomeStatement(chart, entries, { from: "2026-04-01", to: "2027-03-31" }).byCurrency[0],
      "UK Ltd P&L",
    );
    expect(moneyDecimal(pnl.totalIncome)).toBe("4900.00");
    expect(moneyDecimal(pnl.totalExpenses)).toBe("400.00");
    expect(moneyDecimal(pnl.netIncome)).toBe("4500.00");

    const close = createClosingEntry(chart, entries, {
      id: "ltd-close",
      date: "2027-03-31",
      retainedEarningsAccountId: "retained-earnings",
    });
    if (!close) throw new Error("Expected closing entry");

    const bs = must(
      balanceSheet(chart, [...entries, close], "2027-03-31").byCurrency[0],
      "UK Ltd Balance Sheet",
    );
    expect(bs.balanced).toBe(true);
    // Assets: Bank (100 + 4900 - 1000 = 4000) + Equipment (1200) - AccumDepr (400) = 4800
    // Liabilities: DLA 1200
    // Equity: Share Capital (100) + Retained Earnings (4500) - Dividends (1000) = 3600
    expect(moneyDecimal(bs.totalAssets)).toBe("4800.00");
    expect(moneyDecimal(bs.totalLiabilities)).toBe("1200.00");
    expect(moneyDecimal(bs.totalEquity)).toBe("3600.00");
  });

  it("supports UK sole trader capital and owner drawings cleanly", () => {
    const chart = ukSoleTraderChartOfAccounts();
    expect(chart.has("director-loan")).toBe(false);
    expect(chart.has("corporation-tax")).toBe(false);
    expect(chart.get("owner-drawings")?.normalBalance).toBe("debit");

    const entries = [
      createJournalEntry(chart, {
        id: "st-1",
        date: "2026-04-06",
        description: "Client project",
        lines: [
          { accountId: "bank-gbp", direction: "debit", amount: parseMoney("3000.00", "GBP") },
          { accountId: "sales", direction: "credit", amount: parseMoney("3000.00", "GBP") },
        ],
      }),
      createJournalEntry(chart, {
        id: "st-2",
        date: "2026-05-01",
        description: "Owner drawings",
        lines: [
          { accountId: "owner-drawings", direction: "debit", amount: parseMoney("1200.00", "GBP") },
          { accountId: "bank-gbp", direction: "credit", amount: parseMoney("1200.00", "GBP") },
        ],
      }),
    ];

    const bs = must(balanceSheet(chart, entries, "2027-04-05").byCurrency[0], "Sole trader BS");
    expect(bs.balanced).toBe(true);
    expect(moneyDecimal(bs.totalAssets)).toBe("1800.00");
    expect(moneyDecimal(bs.totalEquity)).toBe("1800.00");
  });
  it("deeply freezes default UK account templates and includes Corporation Tax charge", () => {
    expect(Object.isFrozen(ukLtdAccounts)).toBe(true);
    expect(Object.isFrozen(ukLtdAccounts[0])).toBe(true);
    expect(Object.isFrozen(ukSoleTraderAccounts)).toBe(true);
    expect(Object.isFrozen(ukSoleTraderAccounts[0])).toBe(true);
    expect(ukLtdChartOfAccounts().has("corporation-tax-expense")).toBe(true);
  });
});

describe("HMRC UK VAT Return Boxes 1-9", () => {
  it("calculates Boxes 1-9 per HMRC Notice 700/12 including reverse charge scopes, blocked VAT, outside scope, and whole-pound truncation", () => {
    const saleStd = calculateLineTax({
      amount: parseMoney("5000.99", "GBP"),
      rate: ukVatRates.standard20,
    });
    const creditNote = calculateLineTax({
      amount: parseMoney("-200.00", "GBP"),
      rate: ukVatRates.standard20,
    });
    const saleZero = calculateLineTax({
      amount: parseMoney("1000.00", "GBP"),
      rate: ukVatRates.zero,
    });
    const saleExempt = calculateLineTax({
      amount: parseMoney("50.00", "GBP"),
      rate: ukVatRates.exempt,
    });
    const ukHosting = calculateLineTax({
      amount: parseMoney("300.95", "GBP"),
      rate: ukVatRates.standard20,
    });
    const entertainment = calculateLineTax({
      amount: parseMoney("100.00", "GBP"),
      rate: ukVatRates.standard20,
    });
    const usSaas = calculateLineTax({
      amount: parseMoney("400.00", "GBP"),
      rate: ukVatRates.reverseCharge20,
    });
    const domesticRc = calculateLineTax({
      amount: parseMoney("250.00", "GBP"),
      rate: ukVatRates.reverseCharge20,
    });
    const salary = calculateLineTax({
      amount: parseMoney("1047.50", "GBP"),
      rate: ukVatRates.outsideScope,
    });

    const report = calculateUkVatReturn(
      [
        { id: "s1", date: "2026-04-10", direction: "sale", ...saleStd },
        { id: "cn1", date: "2026-04-20", direction: "sale", ...creditNote },
        { id: "s2", date: "2026-05-01", direction: "sale", ...saleZero },
        { id: "s3", date: "2026-05-15", direction: "sale", ...saleExempt },
        { id: "p1", date: "2026-04-12", direction: "purchase", ...ukHosting },
        // Client entertainment: input VAT is blocked (not reclaimed in Box 4), net still in Box 7
        {
          id: "p2",
          date: "2026-05-05",
          direction: "purchase",
          ...entertainment,
          recoverable: false,
        },
        // Imported US SaaS reverse charge: VAT (£80) in Box 1 & Box 4; net (£400) in BOTH Box 6 & Box 7
        {
          id: "p3",
          date: "2026-06-01",
          direction: "purchase",
          ...usSaas,
          reverseChargeScope: "imported-services",
        },
        // UK domestic reverse charge: VAT (£50) in Box 1 & Box 4; net (£250) in Box 7 ONLY (NOT Box 6)
        {
          id: "p4",
          date: "2026-06-10",
          direction: "purchase",
          ...domesticRc,
          reverseChargeScope: "domestic",
        },
        // Outside-scope salary: excluded from Box 6 & Box 7
        { id: "p5", date: "2026-06-28", direction: "purchase", ...salary },
      ],
      { from: "2026-04-01", to: "2026-06-30" },
    );

    // Box 1: saleStd (1000.20) - creditNote (40.00) + usSaas RC (80.00) + domesticRc (50.00) = 1090.20
    expect(moneyDecimal(report.boxes.box1VatDueSales)).toBe("1090.20");
    expect(moneyDecimal(report.boxes.box2VatDueAcquisitions)).toBe("0.00");
    expect(moneyDecimal(report.boxes.box3TotalVatDue)).toBe("1090.20");
    // Box 4: ukHosting (60.19) + usSaas RC (80.00) + domesticRc (50.00) = 190.19 (entertainment £20 blocked!)
    expect(moneyDecimal(report.boxes.box4VatReclaimedCurrPeriod)).toBe("190.19");
    // Box 5: 1090.20 - 190.19 = 900.01 payable
    expect(moneyDecimal(report.boxes.box5NetVatDue)).toBe("900.01");
    expect(moneyDecimal(report.netVatSigned)).toBe("900.01");
    expect(report.direction).toBe("payable");

    // Box 6 exact net: 5000.99 - 200.00 + 1000.00 + 50.00 + 400.00 (imported RC only) = 6250.99 -> truncated to 6250n!
    expect(moneyDecimal(report.exactNetTotals.box6SalesNet)).toBe("6250.99");
    expect(report.boxes.box6TotalValueSalesExVat).toBe(6250n);

    // Box 7 exact net: 300.95 + 100.00 + 400.00 + 250.00 = 1050.95 -> truncated to 1050n!
    expect(moneyDecimal(report.exactNetTotals.box7PurchasesNet)).toBe("1050.95");
    expect(report.boxes.box7TotalValuePurchasesExVat).toBe(1050n);
    expect(report.boxes.box8TotalValueGoodsSuppliedExVat).toBe(0n);
    expect(report.boxes.box9TotalAcquisitionsExVat).toBe(0n);
    expect(moneyDecimal(report.exactNetTotals.outsideScopePurchasesNet)).toBe("1047.50");
    expect(moneyDecimal(report.exactNetTotals.nonRecoverableInputVat)).toBe("20.00");
  });

  it("handles repayment returns (Box 5 magnitude positive, netVatSigned negative) and Northern Ireland EU Boxes 2, 8, and 9", () => {
    const niDispatch = calculateLineTax({
      amount: parseMoney("800.75", "GBP"),
      rate: ukVatRates.zero,
    });
    const niAcquisition = calculateLineTax({
      amount: parseMoney("1000.90", "GBP"),
      rate: ukVatRates.reverseCharge20,
    });
    const localEquipment = calculateLineTax({
      amount: parseMoney("2000.00", "GBP"),
      rate: ukVatRates.standard20,
    });

    const report = calculateUkVatReturn(
      [
        {
          id: "ni-s1",
          date: "2026-07-10",
          direction: "sale",
          ...niDispatch,
          euNiGoodsSupply: true,
        },
        {
          id: "ni-p1",
          date: "2026-07-15",
          direction: "purchase",
          ...niAcquisition,
          euNiAcquisition: true,
        },
        { id: "p-eq", date: "2026-07-20", direction: "purchase", ...localEquipment },
      ],
      { from: "2026-07-01", to: "2026-09-30" },
    );

    // Acquisition VAT (£200.18) goes into Box 2, NOT Box 1 (no double-counting in Box 3!)
    expect(moneyDecimal(report.boxes.box1VatDueSales)).toBe("0.00");
    expect(moneyDecimal(report.boxes.box2VatDueAcquisitions)).toBe("200.18");
    expect(moneyDecimal(report.boxes.box3TotalVatDue)).toBe("200.18");
    // Box 4: acquisition VAT (200.18) + equipment VAT (400.00) = 600.18
    expect(moneyDecimal(report.boxes.box4VatReclaimedCurrPeriod)).toBe("600.18");
    // Box 5: HMRC MTD API requires non-negative magnitude £400.00; signed is -£400.00 reclaimable
    expect(moneyDecimal(report.boxes.box5NetVatDue)).toBe("400.00");
    expect(moneyDecimal(report.netVatSigned)).toBe("-400.00");
    expect(report.direction).toBe("reclaimable");
    // Box 6: 800.75 -> 800n (NI EU acquisition does NOT enter Box 6)
    expect(report.boxes.box6TotalValueSalesExVat).toBe(800n);
    // Box 7: 1000.90 + 2000.00 = 3000.90 -> 3000n
    expect(report.boxes.box7TotalValuePurchasesExVat).toBe(3000n);
    // Box 8: 800.75 -> 800n; Box 9: 1000.90 -> 1000n
    expect(report.boxes.box8TotalValueGoodsSuppliedExVat).toBe(800n);
    expect(report.boxes.box9TotalAcquisitionsExVat).toBe(1000n);
  });

  it("handles empty periods and rejects non-GBP entries and invalid UK VAT flags", () => {
    const empty = calculateUkVatReturn([], { from: "2026-04-01", to: "2026-06-30" });
    expect(empty.direction).toBe("none");
    expect(empty.boxes.box5NetVatDue.minorUnits).toBe(0n);
    expect(empty.boxes.box6TotalValueSalesExVat).toBe(0n);

    const eurSale = calculateLineTax({
      amount: parseMoney("100.00", "EUR"),
      rate: ukVatRates.standard20,
    });
    expectUkVatCode(
      () =>
        calculateUkVatReturn([{ id: "eur-1", date: "2026-04-10", direction: "sale", ...eurSale }], {
          from: "2026-04-01",
          to: "2026-06-30",
        }),
      "currency-mismatch",
    );

    const gbpSale = calculateLineTax({
      amount: parseMoney("100.00", "GBP"),
      rate: ukVatRates.standard20,
    });
    expectUkVatCode(
      () =>
        calculateUkVatReturn(
          [
            {
              id: "bad-scope",
              date: "2026-04-10",
              direction: "purchase",
              ...gbpSale,
              reverseChargeScope: "eu" as never,
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-reverse-charge-scope",
    );
    expectUkVatCode(
      () =>
        calculateUkVatReturn(
          [
            {
              id: "bad-ni-dir",
              date: "2026-04-10",
              direction: "sale",
              ...gbpSale,
              euNiAcquisition: true,
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-eu-ni-flag",
    );
    expectUkVatCode(
      () =>
        calculateUkVatReturn(
          [
            {
              id: "bad-ni-supply",
              date: "2026-04-10",
              direction: "purchase",
              ...gbpSale,
              euNiGoodsSupply: true,
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-eu-ni-flag",
    );

    // Contradictory combinations rejected
    const oosEntry = calculateLineTax({
      amount: parseMoney("100.00", "GBP"),
      rate: ukVatRates.outsideScope,
    });
    const rcEntry = calculateLineTax({
      amount: parseMoney("100.00", "GBP"),
      rate: ukVatRates.reverseCharge20,
    });
    expectUkVatCode(
      () =>
        calculateUkVatReturn(
          [
            {
              id: "oos-ni-acq",
              date: "2026-04-10",
              direction: "purchase",
              ...oosEntry,
              euNiAcquisition: true,
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-eu-ni-flag",
    );
    expectUkVatCode(
      () =>
        calculateUkVatReturn(
          [
            {
              id: "oos-ni-sup",
              date: "2026-04-10",
              direction: "sale",
              ...oosEntry,
              euNiGoodsSupply: true,
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-eu-ni-flag",
    );
    expectUkVatCode(
      () =>
        calculateUkVatReturn(
          [
            {
              id: "std-with-rc-scope",
              date: "2026-04-10",
              direction: "purchase",
              ...gbpSale,
              reverseChargeScope: "imported-services",
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-reverse-charge-scope",
    );
    expectUkVatCode(
      () =>
        calculateUkVatReturn(
          [
            {
              id: "ni-with-rc-scope",
              date: "2026-04-10",
              direction: "purchase",
              ...rcEntry,
              euNiAcquisition: true,
              reverseChargeScope: "imported-services",
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-reverse-charge-scope",
    );
    expectUkVatCode(
      () =>
        calculateUkVatReturn(
          [
            {
              id: "b2b-on-std",
              date: "2026-04-10",
              direction: "sale",
              ...gbpSale,
              b2bExportedService: true,
            },
          ],
          { from: "2026-04-01", to: "2026-06-30" },
        ),
      "invalid-b2b-export-flag",
    );
  });

  it("handles Notice 741A B2B exported services, negative Boxes 6-9 truncation, default RC scope, RC sales, out-of-period entries, and values above MAX_SAFE_INTEGER", () => {
    const b2bExport = calculateLineTax({
      amount: parseMoney("2500.99", "GBP"),
      rate: ukVatRates.outsideScope,
    });
    const rcDefault = calculateLineTax({
      amount: parseMoney("100.00", "GBP"),
      rate: ukVatRates.reverseCharge5,
    });
    const rcSale = calculateLineTax({
      amount: parseMoney("500.00", "GBP"),
      rate: ukVatRates.reverseCharge20,
    });
    const report = calculateUkVatReturn(
      [
        // Outside period -> ignored
        {
          id: "before",
          date: "2026-03-31",
          direction: "sale",
          ...b2bExport,
          b2bExportedService: true,
        },
        // Inclusive boundary dates included; Notice 741A B2B export enters Box 6 with 0 VAT
        {
          id: "b2b-us",
          date: "2026-04-01",
          direction: "sale",
          ...b2bExport,
          b2bExportedService: true,
        },
        // Reverse-charge sale (e.g. UK CIS supplier): Box 1 = 0, Box 6 += 500
        { id: "cis-sale", date: "2026-05-01", direction: "sale", ...rcSale },
        // Reverse-charge 5% purchase with omitted scope defaults to imported-services (Box 6 & Box 7 += 100)
        // Blocked input VAT: Box 1 += 5.00, Box 4 += 0.00 -> net payable £5.00
        {
          id: "rc-5-blocked",
          date: "2026-06-30",
          direction: "purchase",
          ...rcDefault,
          recoverable: false,
        },
      ],
      { from: "2026-04-01", to: "2026-06-30" },
    );

    expect(moneyDecimal(report.boxes.box1VatDueSales)).toBe("5.00");
    expect(moneyDecimal(report.boxes.box4VatReclaimedCurrPeriod)).toBe("0.00");
    expect(moneyDecimal(report.boxes.box5NetVatDue)).toBe("5.00");
    // Box 6: 2500.99 + 500.00 + 100.00 = 3100.99 -> 3100n; outsideScopeSalesNet stays 0.00
    expect(report.boxes.box6TotalValueSalesExVat).toBe(3100n);
    expect(report.boxes.box7TotalValuePurchasesExVat).toBe(100n);
    expect(moneyDecimal(report.exactNetTotals.outsideScopeSalesNet)).toBe("0.00");

    // Negative net totals truncate towards zero (-100.99 -> -100n, -0.99 -> 0n)
    const bigCredit = calculateLineTax({
      amount: parseMoney("-100.99", "GBP"),
      rate: ukVatRates.standard20,
    });
    const tinyCredit = calculateLineTax({
      amount: parseMoney("-0.99", "GBP"),
      rate: ukVatRates.standard20,
    });
    const negReport = calculateUkVatReturn(
      [
        { id: "neg-s", date: "2026-04-10", direction: "sale", ...bigCredit },
        { id: "neg-p", date: "2026-04-10", direction: "purchase", ...tinyCredit },
      ],
      { from: "2026-04-01", to: "2026-06-30" },
    );
    expect(negReport.boxes.box6TotalValueSalesExVat).toBe(-100n);
    expect(negReport.boxes.box7TotalValuePurchasesExVat).toBe(0n);

    // Values above Number.MAX_SAFE_INTEGER stay exact
    const hugeSale = calculateLineTax({
      amount: parseMoney("9007199254740993.99", "GBP"),
      rate: ukVatRates.standard20,
    });
    const hugeReport = calculateUkVatReturn(
      [{ id: "huge", date: "2026-04-10", direction: "sale", ...hugeSale }],
      { from: "2026-04-01", to: "2026-06-30" },
    );
    expect(hugeReport.boxes.box6TotalValueSalesExVat).toBe(9007199254740993n);
    expect(moneyDecimal(hugeReport.boxes.box1VatDueSales)).toBe("1801439850948198.80");
  });
});

describe("UK field normalizers and validators", () => {
  it("normalizes and validates UK postcodes per Royal Mail / BS 7666", () => {
    expect(normalizeUkPostcode("  sw1a1aa ")).toBe("SW1A 1AA");
    for (const valid of [
      "SW1A 1AA",
      "ec1a 1bb",
      "M1 1AE",
      "B338TH",
      "CR2 6XH",
      "DN55 1PT",
      "GIR 0AA",
    ]) {
      const res = validateUkPostcode(valid);
      expect(res.valid).toBe(true);
    }
    // Rejects forbidden final inward letters (C, I, K, M, O, V), invalid area, empty, untyped
    for (const invalid of ["", "   ", "SW1A 1CI", "SW1A 1KM", "SW1A 1OV", "12345", "Q1 1AA"]) {
      expect(validateUkPostcode(invalid).valid).toBe(false);
    }
    expect(validateUkPostcode(null as never).valid).toBe(false);
  });

  it("normalizes and validates Companies House registration numbers", () => {
    expect(normalizeUkCompanyNumber("sc 123456")).toBe("SC123456");
    for (const valid of ["01234567", "SC123456", "NI012345", "OC301234", "R0000123"]) {
      expect(validateUkCompanyNumber(valid).valid).toBe(true);
    }
    for (const invalid of ["", "   ", "00000000", "1234567", "123456789", "ABC12345", "R1234567"]) {
      expect(validateUkCompanyNumber(invalid).valid).toBe(false);
    }
  });

  it("validates UK VAT registration numbers with official HMRC Modulus 97 and Modulus 97-55 algorithms and range exclusions", () => {
    // Synthetic base 1234567 -> weighted sum = 112:
    // Standard mod-97: (112 + 82) % 97 === 0 -> GB123456782
    // Mod 97-55: (112 + 55 + 27) % 97 === 0 -> GB123456727 (NOT 40!)
    expect(normalizeUkVatNumber("123 4567 82")).toBe("GB123456782");
    expect(normalizeUkVatNumber("FR123456782")).toBe("FR123456782");
    expect(validateUkVatNumber("123 4567 82")).toEqual({ valid: true, normalized: "GB123456782" });
    expect(validateUkVatNumber("GB 123456727")).toEqual({ valid: true, normalized: "GB123456727" });
    expect(validateUkVatNumber("GB 123456740")).toMatchObject({
      valid: false,
      code: "invalid-uk-vat-checksum",
    });
    expect(validateUkVatNumber("XI123456782")).toEqual({ valid: true, normalized: "XI123456782" });
    // Real-format post-2009 Mod 97-55 numbers:
    expect(validateUkVatNumber("GB364698938").valid).toBe(true);
    expect(validateUkVatNumber("GB453025227").valid).toBe(true);
    // Check digit 00 edge case: base 9300100 -> weighted sum = 97 -> check 00
    expect(validateUkVatNumber("GB930010000")).toEqual({ valid: true, normalized: "GB930010000" });
    // Excluded HMRC/VIES base ranges:
    // base 0100001 -> weighted sum = 9 -> standard check 88, but 0100000..0999999 is excluded!
    expect(validateUkVatNumber("GB010000188").valid).toBe(false);
    // base 9500000 -> weighted sum = 107 -> standard check 87, but 9490001..9700000 is excluded from standard mod-97!
    expect(validateUkVatNumber("GB950000087").valid).toBe(false);
    // base 0000001 -> weighted sum = 2 -> mod 97-55 check 40, but mod 97-55 requires base >= 1000001!
    expect(validateUkVatNumber("GB000000140").valid).toBe(false);
    // 12-digit branch trader (branch 001 valid, branch 000 invalid with non-checksum error code)
    expect(validateUkVatNumber("GB123456782001")).toEqual({
      valid: true,
      normalized: "GB123456782001",
    });
    expect(validateUkVatNumber("GB123456782000")).toMatchObject({
      valid: false,
      code: "invalid-uk-vat-number",
    });
    // Foreign VAT prefix hits prefix guard cleanly
    expect(validateUkVatNumber("FR123456782")).toMatchObject({
      valid: false,
      code: "invalid-uk-vat-number",
    });
    // Government dept & health authority
    expect(validateUkVatNumber("GBGD001").valid).toBe(true);
    expect(validateUkVatNumber("GD001")).toEqual({ valid: true, normalized: "GBGD001" });
    expect(validateUkVatNumber("GBHA500").valid).toBe(true);
    expect(validateUkVatNumber("GBGD500").valid).toBe(false);
    expect(validateUkVatNumber("GBHA499").valid).toBe(false);

    for (const invalid of ["", "   ", "GB123456783", "GB000000000", "GB123456797", "GB12345"]) {
      expect(validateUkVatNumber(invalid).valid).toBe(false);
    }
    expect(validateUkVatNumber(undefined as never).valid).toBe(false);
  });

  it("normalizes and validates UK UTR (with HMRC Modulus 11 checksum), sort code, and 8-digit bank account number", () => {
    // Base digits 234567890 -> weighted sum = 2*6+3*7+4*8+5*9+6*10+7*5+8*4+9*3+0*2 = 264 -> 264 % 11 = 0 -> check digit '2'
    expect(normalizeUkUtr("22345 67890")).toBe("2234567890");
    expect(validateUkUtr("22345 67890")).toEqual({ valid: true, normalized: "2234567890" });
    expect(validateUkUtr("1234567890")).toMatchObject({
      valid: false,
      code: "invalid-uk-utr-checksum",
    });
    expect(validateUkUtr("0000000000")).toMatchObject({
      valid: false,
      code: "invalid-uk-utr-checksum",
    });
    expect(validateUkUtr("223456789")).toMatchObject({ valid: false, code: "invalid-uk-utr" });
    expect(validateUkUtr(123 as never).valid).toBe(false);

    expect(normalizeUkSortCode("040075")).toBe("04-00-75");
    expect(validateUkSortCode("04 00 75")).toEqual({ valid: true, normalized: "04-00-75" });
    expect(validateUkSortCode("04007").valid).toBe(false);
    expect(validateUkSortCode(null as never).valid).toBe(false);

    expect(normalizeUkBankAccountNumber("1234 5678")).toBe("12345678");
    expect(validateUkBankAccountNumber("1234 5678")).toEqual({
      valid: true,
      normalized: "12345678",
    });
    expect(validateUkBankAccountNumber("1234567").valid).toBe(false);
    expect(validateUkBankAccountNumber(undefined as never).valid).toBe(false);
  });
});
