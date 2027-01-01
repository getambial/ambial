import { describe, expect, it, vi } from "vitest";
import type { SuggestedWalletOpening } from "@/lib/opening-balances";
import {
  findMatchingWallets,
  type ImportedStatementRow,
  type ImportedWallet,
} from "@/lib/statement-import";
import { inspectBankCsv } from "@/server/imports/csv/read-statement";

vi.mock("@/app/app/companies/[companyId]/bank-accounts/wallet-actions", () => ({
  linkWalletSourceAction: vi.fn(),
  renameWalletAction: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/settings/opening-balance-actions", () => ({
  deleteOpeningBalanceAction: vi.fn(),
  saveOpeningBalanceAction: vi.fn(),
}));
vi.mock("@/features/personal-expenses/personal-expense-dialog", () => ({
  PersonalExpenseDialog: () => null,
}));
vi.mock("@/features/transactions/bank-rule-batch-dialog", () => ({
  BankRuleBatchDialog: () => null,
}));
vi.mock("@/features/transactions/bank-rule-dialog", () => ({
  BankRuleDialog: () => null,
}));
vi.mock("@/features/transactions/bank-rules-panel", () => ({
  BankRulesPanel: () => null,
}));
vi.mock("@/features/transactions/imported-transaction-detail", () => ({
  ImportedTransactionDetail: () => null,
  statementTypeLabels: {},
}));
vi.mock("@/features/transactions/personal-expenses-table", () => ({
  PersonalExpensesTable: () => null,
}));
vi.mock("@/features/transactions/transaction-table", () => ({
  TransactionTable: () => null,
}));

import { formatOpeningWalletSubtitle } from "@/features/companies/opening-balances-settings";
import {
  buildTransactionWalletOptions,
  resolveTransactionWalletFilter,
} from "@/features/transactions/transactions-screen";
import { applyCsvMappingChange, initialCsvMapping, isCsvMappingReady } from "./csv-column-mapper";
import { formatLinkableWalletOptionLabel } from "./wallet-management-controls";

function wallet(overrides: Partial<ImportedWallet>): ImportedWallet {
  return {
    walletId: "wal_1",
    provider: "csv",
    account: "Main",
    currency: "GBP",
    rowCount: 12,
    earliestDate: "2026-01-01",
    latestDate: "2026-01-31",
    latestBalance: { currency: "GBP", minorUnits: "10000" },
    sources: [{ provider: "csv", account: "Old CSV Account" }],
    ...overrides,
  };
}

function txRow(overrides: Partial<ImportedStatementRow>): ImportedStatementRow {
  const money = { currency: "GBP" as const, minorUnits: "-500" };
  return {
    id: "tx-1",
    walletId: "wal_ab",
    walletName: "Main",
    provider: "csv",
    account: "Old CSV",
    rowNumber: 2,
    transactionId: "src-1",
    type: "DEBIT",
    completedDate: "2026-01-10",
    description: "Coffee",
    reference: "",
    amount: money,
    paymentAmount: money,
    originalAmount: money,
    fee: { currency: "GBP", minorUnits: "0" },
    balance: money,
    exchangeRate: null,
    importedAt: "2026-01-10T10:00:00Z",
    evidenceHash: "hash-1",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: null,
    reviewable: true,
    ...overrides,
  };
}

describe("formatLinkableWalletOptionLabel", () => {
  it("distinguishes identically named wallets using original source account names and date ranges", () => {
    const first = formatLinkableWalletOptionLabel(
      wallet({
        walletId: "wal_1",
        account: "Main",
        earliestDate: "2026-01-01",
        latestDate: "2026-01-31",
        sources: [{ provider: "csv", account: "Barclays 2026 Q1" }],
      }),
      true,
    );
    const second = formatLinkableWalletOptionLabel(
      wallet({
        walletId: "wal_2",
        account: "Main",
        earliestDate: "2026-02-01",
        latestDate: "2026-02-28",
        sources: [{ provider: "csv", account: "Starling Export" }],
      }),
      true,
    );

    expect(first).not.toBe(second);
    expect(first).toContain("Barclays 2026 Q1");
    expect(first).toContain("1 Jan 2026 to 31 Jan 2026");
    expect(second).toContain("Starling Export");
    expect(second).toContain("1 Feb 2026 to 28 Feb 2026");
  });

  it("omits redundant source name when unique and unchanged, and labels empty wallets clearly", () => {
    const unchanged = formatLinkableWalletOptionLabel(
      wallet({
        account: "Starling Business",
        provider: "starling",
        rowCount: 0,
        earliestDate: null,
        latestDate: null,
        sources: [{ provider: "starling", account: "Starling Business" }],
      }),
      false,
    );
    expect(unchanged).toBe("Starling Business (Starling Bank · GBP · no transactions)");
  });
});

describe("wallet disambiguation in Transactions and Opening balances", () => {
  it("disambiguates identically named wallets in Transactions and resolves legacy URL filters canonically", () => {
    const rows = [
      txRow({ id: "t1", walletId: "wal_ab", walletName: "Main", provider: "csv", account: "Old" }),
      txRow({
        id: "t2",
        walletId: "wal_ab",
        walletName: "Main",
        provider: "starling",
        account: "Live Feed",
      }),
      txRow({
        id: "t3",
        walletId: "wal_cd",
        walletName: "Main",
        provider: "csv",
        account: "Other CSV",
      }),
    ];
    const options = buildTransactionWalletOptions(rows);
    expect(options).toHaveLength(2);
    expect(options[0]?.label).not.toBe(options[1]?.label);
    expect(options[0]?.label).toContain("CSV: Old");
    expect(options[0]?.label).toContain("Starling Bank: Live Feed");
    expect(options[1]?.label).toContain("CSV: Other CSV");

    // Unambiguous legacy 3-part URL resolves to canonical durable walletId so linked rows stay together
    const resolvedLegacy = resolveTransactionWalletFilter(
      JSON.stringify(["csv", "Old", "GBP"]),
      options,
    );
    expect(resolvedLegacy).toEqual({
      selectedValue: "wal_ab",
      matchingKeys: ["wal_ab"],
      fallbackOption: null,
    });

    // Ambiguous legacy 2-part URL keeps both matching wallets active with an explicit visible option
    const resolvedAmbiguous = resolveTransactionWalletFilter(
      JSON.stringify(["Main", "GBP"]),
      options,
    );
    expect(resolvedAmbiguous.selectedValue).toBe(JSON.stringify(["Main", "GBP"]));
    expect(resolvedAmbiguous.matchingKeys).toEqual(["wal_ab", "wal_cd"]);
    expect(resolvedAmbiguous.fallbackOption?.label).toContain("multiple wallets");
  });

  it("disambiguates identically named opening-balance cards using source accounts and first transaction date", () => {
    const a: SuggestedWalletOpening = {
      walletId: "wal_1",
      provider: "csv",
      account: "Main",
      currency: "GBP",
      earliestDate: "2026-01-01",
      impliedOpening: null,
      sources: [{ provider: "csv", account: "Barclays CSV" }],
    };
    const b: SuggestedWalletOpening = {
      walletId: "wal_2",
      provider: "csv",
      account: "Main",
      currency: "GBP",
      earliestDate: "2026-02-01",
      impliedOpening: null,
      sources: [{ provider: "csv", account: "Monzo CSV" }],
    };
    const subA = formatOpeningWalletSubtitle(a, true);
    const subB = formatOpeningWalletSubtitle(b, true);
    expect(subA).not.toBe(subB);
    expect(subA).toContain("Barclays CSV");
    expect(subA).toContain("1 Jan 2026");
    expect(subB).toContain("Monzo CSV");
    expect(subB).toContain("1 Feb 2026");
  });

  it("resolves 3-part legacy wallet URLs against actual sources independent of period visibility and never collides with display names", () => {
    const janRow = txRow({
      id: "t-old-jan",
      walletId: "wal_0",
      walletName: "Main",
      provider: "csv",
      account: "Old",
      completedDate: "2026-01-10",
    });
    const febRow = txRow({
      id: "t-other-feb",
      walletId: "wal_1",
      walletName: "Old",
      provider: "csv",
      account: "Other",
      completedDate: "2026-02-10",
    });
    const allOptions = buildTransactionWalletOptions([janRow, febRow], [janRow, febRow]);
    const febOnlyOptions = buildTransactionWalletOptions([febRow], [janRow, febRow]);
    const legacyParam = JSON.stringify(["csv", "Old", "GBP"]);

    // With both wallets present, 3-part legacy key resolves unambiguously to wal_0 (actual source)
    expect(resolveTransactionWalletFilter(legacyParam, allOptions, allOptions)).toEqual({
      selectedValue: "wal_0",
      matchingKeys: ["wal_0"],
      fallbackOption: null,
    });

    // When only wal_1 appears in the selected period, legacy key still resolves to wal_0 (0 rows in Feb), never wal_1
    const febResolved = resolveTransactionWalletFilter(legacyParam, febOnlyOptions, allOptions);
    expect(febResolved.selectedValue).toBe("wal_0");
    expect(febResolved.matchingKeys).toEqual(["wal_0"]);
    expect(febResolved.fallbackOption?.value).toBe("wal_0");

    // Shared Bank Accounts selector helper resolves to wal_0 exclusively as well
    const bankWallets = [
      wallet({
        walletId: "wal_0",
        account: "Main",
        sources: [{ provider: "csv", account: "Old" }],
      }),
      wallet({
        walletId: "wal_1",
        account: "Old",
        sources: [{ provider: "csv", account: "Other" }],
      }),
    ];
    expect(findMatchingWallets(legacyParam, bankWallets).map((w) => w.walletId)).toEqual(["wal_0"]);

    // Authoritative companyWallets resolves zero-transaction linked sources consistently with Bank accounts
    const companyWallets = [
      {
        id: "wal_0",
        name: "Main",
        currency: "GBP" as const,
        archived: false,
        sources: [
          { provider: "csv", accountName: "Old", currency: "GBP" as const },
          { provider: "starling", accountName: "Live", currency: "GBP" as const },
        ],
      },
      {
        id: "wal_1",
        name: "Live",
        currency: "GBP" as const,
        archived: false,
        sources: [{ provider: "csv", accountName: "Other", currency: "GBP" as const }],
      },
    ];
    const txWithZeroTxSource = [
      txRow({
        id: "t-old",
        walletId: "wal_0",
        walletName: "Main",
        provider: "csv",
        account: "Old",
      }),
      txRow({
        id: "t-other",
        walletId: "wal_1",
        walletName: "Live",
        provider: "csv",
        account: "Other",
      }),
    ];
    const authoritativeAll = buildTransactionWalletOptions(
      txWithZeroTxSource,
      txWithZeroTxSource,
      companyWallets,
      true,
    );
    const authoritativePeriod = buildTransactionWalletOptions(
      txWithZeroTxSource,
      txWithZeroTxSource,
      companyWallets,
      false,
    );
    expect(
      resolveTransactionWalletFilter(
        JSON.stringify(["starling", "Live", "GBP"]),
        authoritativePeriod,
        authoritativeAll,
      ),
    ).toEqual({
      selectedValue: "wal_0",
      matchingKeys: ["wal_0"],
      fallbackOption: null,
    });
    expect(
      resolveTransactionWalletFilter(
        JSON.stringify(["Live", "GBP"]),
        authoritativePeriod,
        authoritativeAll,
      ),
    ).toEqual({
      selectedValue: "wal_0",
      matchingKeys: ["wal_0"],
      fallbackOption: null,
    });
  });

  it("requires explicit currency selection on ambiguous CSV symbols instead of inheriting company reporting currency", () => {
    const dollarInspect = inspectBankCsv("Date,Description,Amount\n2026-03-01,Vendor,$12.00");
    expect(dollarInspect.currencyAmbiguous).toBe(true);
    const cadMapping = initialCsvMapping("us-card.csv", dollarInspect, "CAD");
    expect(cadMapping.currency).toBe("");
    expect(isCsvMappingReady(cadMapping)).toBe(false);
    expect(isCsvMappingReady({ ...cadMapping, currency: "USD" })).toBe(true);

    const yenInspect = inspectBankCsv("Date,Description,Amount\n2026-03-01,Vendor,¥1000");
    expect(yenInspect.currencyAmbiguous).toBe(true);
    const cnyMapping = initialCsvMapping("tokyo.csv", yenInspect, "CNY");
    expect(cnyMapping.currency).toBe("");
    expect(isCsvMappingReady(cnyMapping)).toBe(false);
    expect(isCsvMappingReady({ ...cnyMapping, currency: "JPY" })).toBe(true);

    // Remapping active monetary columns must re-evaluate inferred currency (e.g. clearing CAD
    // when moving from Converted amount (CAD) or removing Balance (CAD) alongside Amount ($)).
    const remapInspect = inspectBankCsv(
      "Date;Description;Amount ($);Balance (CAD)\n2026-03-01;Supplier;100;100",
    );
    expect(remapInspect.suggested.currency).toBe("CAD");
    const initialWithBal = initialCsvMapping("cad.csv", remapInspect, "GBP");
    expect(initialWithBal.currency).toBe("CAD");
    const afterClearBal = applyCsvMappingChange(
      initialWithBal,
      "balanceColumn",
      "",
      remapInspect,
      false,
      "GBP",
    );
    expect(afterClearBal.mapping.currency).toBe("");
    expect(afterClearBal.currencyAmbiguous).toBe(true);
    expect(isCsvMappingReady(afterClearBal.mapping)).toBe(false);

    // Deliberate user currency selection is preserved across subsequent monetary column edits
    const userPicked = applyCsvMappingChange(
      afterClearBal.mapping,
      "currency",
      "USD",
      remapInspect,
      false,
      "GBP",
    );
    expect(userPicked.currencyTouchedByUser).toBe(true);
    const afterReaddBal = applyCsvMappingChange(
      userPicked.mapping,
      "balanceColumn",
      "Balance (CAD)",
      remapInspect,
      userPicked.currencyTouchedByUser,
      "GBP",
      userPicked.currencyAmbiguous,
    );
    expect(afterReaddBal.mapping.currency).toBe("USD");

    // Unrelated edits (e.g. accountName) must preserve active currencyAmbiguous state
    const afterRename = applyCsvMappingChange(
      afterClearBal.mapping,
      "accountName",
      "Renamed Wallet",
      remapInspect,
      false,
      "GBP",
      afterClearBal.currencyAmbiguous,
    );
    expect(afterRename.currencyAmbiguous).toBe(true);
    expect(isCsvMappingReady(afterRename.mapping)).toBe(false);

    // Selecting and clearing a currencyColumn must NOT preserve stale inferred CAD when remapping to Gross ($)
    const fxInspect = inspectBankCsv(
      "Date;Description;Amount (CAD);Gross ($);FX\n2026-03-01;Supplier;140;100;USD",
    );
    const step0 = initialCsvMapping("fx.csv", fxInspect, "GBP");
    expect(step0.currency).toBe("CAD");
    const step1 = applyCsvMappingChange(
      step0,
      "currencyColumn",
      "FX",
      fxInspect,
      false,
      "GBP",
      false,
    );
    expect(step1.currencyTouchedByUser).toBe(false);
    const step2 = applyCsvMappingChange(
      step1.mapping,
      "amountColumn",
      "Gross ($)",
      fxInspect,
      step1.currencyTouchedByUser,
      "GBP",
      step1.currencyAmbiguous,
    );
    const step3 = applyCsvMappingChange(
      step2.mapping,
      "currencyColumn",
      "",
      fxInspect,
      step2.currencyTouchedByUser,
      "GBP",
      step2.currencyAmbiguous,
    );
    expect(step3.mapping.currency).toBe("");
    expect(step3.currencyAmbiguous).toBe(true);
    expect(isCsvMappingReady(step3.mapping)).toBe(false);

    // Removing Balance (EUR) alongside a dedicated Currency=EUR column retains EUR instead of reverting to GBP
    const curColInspect = inspectBankCsv(
      "Date;Description;Amount;Currency;Balance (EUR)\n2026-03-01;Supplier;100;EUR;100",
    );
    expect(curColInspect.suggested.currency).toBe("EUR");
    expect(curColInspect.detectedCurrencyColumnValue).toBe("EUR");
    const curInit = initialCsvMapping("eu.csv", curColInspect, "GBP");
    const afterRemoveBal = applyCsvMappingChange(
      curInit,
      "balanceColumn",
      "",
      curColInspect,
      false,
      "GBP",
      false,
    );
    expect(afterRemoveBal.mapping.currency).toBe("EUR");
    expect(afterRemoveBal.currencyAmbiguous).toBe(false);

    // Removing Balance (USD) when Amount ($) is paired with Currency=USD retains compatible USD
    const compatDollarInspect = inspectBankCsv(
      "Date;Description;Amount ($);Currency;Balance (USD)\n2026-03-01;Supplier;100;USD;100",
    );
    expect(compatDollarInspect.suggested.currency).toBe("USD");
    const compatDollarInit = initialCsvMapping("usd.csv", compatDollarInspect, "GBP");
    const afterRemoveUsdBal = applyCsvMappingChange(
      compatDollarInit,
      "balanceColumn",
      "",
      compatDollarInspect,
      false,
      "GBP",
      false,
    );
    expect(afterRemoveUsdBal.mapping.currency).toBe("USD");
    expect(afterRemoveUsdBal.currencyAmbiguous).toBe(false);
    expect(isCsvMappingReady(afterRemoveUsdBal.mapping)).toBe(true);

    // Removing malformed Balance (EUR) ("1€2") alongside Currency=EUR resolves to EUR instead of GBP
    const malformedBalInspect = inspectBankCsv(
      "Date;Description;Amount;Currency;Balance (EUR)\n2026-03-01;Supplier;100;EUR;1€2",
    );
    expect(malformedBalInspect.currencyAmbiguous).toBe(true);
    expect(malformedBalInspect.detectedCurrencyColumnValue).toBe("EUR");
    const malformedBalInit = initialCsvMapping("bad-bal.csv", malformedBalInspect, "GBP");
    expect(malformedBalInit.currency).toBe("");
    const afterRemoveMalformedBal = applyCsvMappingChange(
      malformedBalInit,
      "balanceColumn",
      "",
      malformedBalInspect,
      false,
      "GBP",
      true,
    );
    expect(afterRemoveMalformedBal.mapping.currency).toBe("EUR");
    expect(afterRemoveMalformedBal.currencyAmbiguous).toBe(false);
    expect(isCsvMappingReady(afterRemoveMalformedBal.mapping)).toBe(true);

    // Absent currency evidence must use the company default currency consistently on load and remap
    const plainInspect = inspectBankCsv(
      "Date;Description;Amount;Balance\n2026-03-01;Supplier;-1.00;10.00",
    );
    expect(plainInspect.suggested.currency).toBeUndefined();
    expect(plainInspect.currencyAmbiguous).toBeUndefined();
    const eurCompanyInit = initialCsvMapping("plain.csv", plainInspect, "EUR");
    expect(eurCompanyInit.currency).toBe("EUR");
    const eurCompanyAfterRemoveBal = applyCsvMappingChange(
      eurCompanyInit,
      "balanceColumn",
      "",
      plainInspect,
      false,
      "EUR",
      false,
    );
    expect(eurCompanyAfterRemoveBal.mapping.currency).toBe("EUR");
    expect(eurCompanyAfterRemoveBal.currencyAmbiguous).toBe(false);

    // Compatible compound symbols ("$" + "US$") retain intersected USD compatibility when remapping
    const multiCompatInspect = inspectBankCsv(
      [
        "Date;Description;Amount;Currency;Balance",
        "2026-03-01;Supplier;$1.00;USD;$1.00",
        "2026-03-02;Supplier;US$2.00;USD;$3.00",
      ].join("\n"),
    );
    expect(multiCompatInspect.suggested.currency).toBe("USD");
    const multiCompatInit = initialCsvMapping("us.csv", multiCompatInspect, "GBP");
    const afterRemoveMultiBal = applyCsvMappingChange(
      multiCompatInit,
      "balanceColumn",
      "",
      multiCompatInspect,
      false,
      "GBP",
      false,
    );
    expect(afterRemoveMultiBal.mapping.currency).toBe("USD");
    expect(afterRemoveMultiBal.currencyAmbiguous).toBe(false);
    expect(isCsvMappingReady(afterRemoveMultiBal.mapping)).toBe(true);
  });
});
