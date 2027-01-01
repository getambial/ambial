import { describe, expect, it, vi } from "vitest";
import type { SuggestedWalletOpening } from "@/lib/opening-balances";
import type { ImportedStatementRow, ImportedWallet } from "@/lib/statement-import";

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
});
