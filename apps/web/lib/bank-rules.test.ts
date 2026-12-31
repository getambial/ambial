import { describe, expect, it } from "vitest";
import {
  type BankRule,
  doesBankRuleMatchTransaction,
  matchBankRuleForTransaction,
  normalizeBankRuleInput,
  parseRuleAmountBound,
  planBankRuleMatches,
  previewBankRuleDraft,
  sortBankRules,
  suggestRuleMatchValue,
} from "./bank-rules";
import type { ImportedStatementRow } from "./statement-import";

function makeRule(overrides: Partial<BankRule> = {}): BankRule {
  return {
    id: "rule-1",
    companyId: "comp-1",
    name: "Vercel",
    position: 0,
    enabled: true,
    autoApprove: false,
    actionType: "expense",
    matchField: "description_or_reference",
    matchOperator: "contains",
    matchValue: "vercel",
    accountFilter: null,
    currencyFilter: null,
    minAmountMinor: null,
    maxAmountMinor: null,
    categoryId: "cat-subs",
    categoryName: "Subscriptions",
    categoryArchived: false,
    vatRateId: null,
    expenseDescription: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeTx(overrides: Partial<ImportedStatementRow> = {}): ImportedStatementRow {
  return {
    id: "tx-1",
    provider: "revolut",
    rowNumber: 2,
    account: "Main GBP",
    transactionId: "src-1",
    type: "CARD_PAYMENT",
    completedDate: "2026-04-15",
    description: "VERCEL INC SAN FRANCISCO",
    reference: "INV-8841",
    amount: { currency: "GBP", minorUnits: "-2000" },
    paymentAmount: { currency: "GBP", minorUnits: "-2000" },
    originalAmount: { currency: "GBP", minorUnits: "-2000" },
    fee: { currency: "GBP", minorUnits: "0" },
    balance: { currency: "GBP", minorUnits: "100000" },
    exchangeRate: null,
    importedAt: "2026-04-16T10:00:00.000Z",
    evidenceHash: "hash-1",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: { currency: "GBP", minorUnits: "2000" },
    directorLoan: false,
    directorLoanRepayment: false,
    matchedInvoice: null,
    matchedStripePayout: null,
    reviewable: true,
    ...overrides,
  };
}

describe("normalizeBankRuleInput & parseRuleAmountBound", () => {
  it("normalises valid inputs, defaults name to matchValue, and enforces multi-currency amount invariants", () => {
    const ok = normalizeBankRuleInput({
      name: "",
      matchValue: "  vercel  ",
      categoryId: "cat-subs",
      currencyFilter: "gbp",
      minAmountMinor: "1000",
      maxAmountMinor: "5000",
    });
    expect(ok).toEqual({
      ok: true,
      value: {
        name: "vercel",
        enabled: true,
        autoApprove: false,
        matchField: "description_or_reference",
        matchOperator: "contains",
        matchValue: "vercel",
        accountFilter: null,
        currencyFilter: "GBP",
        minAmountMinor: "1000",
        maxAmountMinor: "5000",
        categoryId: "cat-subs",
        vatRateId: null,
        expenseDescription: null,
      },
    });

    // Amount bounds without explicit currency must fail (never compare across unlike currencies).
    expect(
      normalizeBankRuleInput({
        name: "Broken",
        matchValue: "aws",
        categoryId: "cat-subs",
        minAmountMinor: "100",
      }).ok,
    ).toBe(false);

    // min > max must fail.
    expect(
      normalizeBankRuleInput({
        name: "Inverted",
        matchValue: "aws",
        categoryId: "cat-subs",
        currencyFilter: "GBP",
        minAmountMinor: "5000",
        maxAmountMinor: "1000",
      }).ok,
    ).toBe(false);

    // Rejects negative/non-digit minor units and invalid ISO currency codes.
    expect(
      normalizeBankRuleInput({
        name: "Negative",
        matchValue: "aws",
        categoryId: "cat-subs",
        currencyFilter: "GBP",
        minAmountMinor: "-100",
      }).ok,
    ).toBe(false);
    expect(
      normalizeBankRuleInput({
        name: "Bad Currency",
        matchValue: "aws",
        categoryId: "cat-subs",
        currencyFilter: "ZZZ",
      }).ok,
    ).toBe(false);
  });

  it("parses decimal bounds accurately across 0/2/3-decimal currencies and huge bigint amounts", () => {
    expect(parseRuleAmountBound("1500", "JPY")).toBe("1500");
    expect(parseRuleAmountBound("15.50", "JPY")).toBe("invalid");
    expect(parseRuleAmountBound("25.50", "GBP")).toBe("2550");
    expect(parseRuleAmountBound("12.345", "KWD")).toBe("12345");
    expect(parseRuleAmountBound("99999999999999.99", "GBP")).toBe("9999999999999999");
    expect(parseRuleAmountBound("-5.00", "GBP")).toBe("invalid");
  });
});

describe("doesBankRuleMatchTransaction", () => {
  it("supports contains, starts_with, exact across description/reference with whitespace & case normalisation", () => {
    const tx = makeTx({
      description: "  Card Payment   to Vercel  Inc ",
      reference: "SUB-2026-01",
    });

    expect(
      doesBankRuleMatchTransaction(
        makeRule({
          matchField: "description",
          matchOperator: "contains",
          matchValue: "vercel inc",
        }),
        tx,
      ),
    ).toBe(true);
    expect(
      doesBankRuleMatchTransaction(
        makeRule({
          matchField: "description",
          matchOperator: "starts_with",
          matchValue: "card payment",
        }),
        tx,
      ),
    ).toBe(true);
    expect(
      doesBankRuleMatchTransaction(
        makeRule({ matchField: "description", matchOperator: "exact", matchValue: "vercel inc" }),
        tx,
      ),
    ).toBe(false);
    expect(
      doesBankRuleMatchTransaction(
        makeRule({ matchField: "reference", matchOperator: "starts_with", matchValue: "sub-2026" }),
        tx,
      ),
    ).toBe(true);
    expect(
      doesBankRuleMatchTransaction(
        makeRule({ matchField: "reference", matchOperator: "contains", matchValue: "vercel" }),
        tx,
      ),
    ).toBe(false);
  });

  it("enforces exact bigint amount bounds (including values above MAX_SAFE_INTEGER) and currency/account isolation", () => {
    const hugeMinor = "9007199254740995"; // > Number.MAX_SAFE_INTEGER
    const hugeTx = makeTx({
      account: "Treasury GBP",
      amount: { currency: "GBP", minorUnits: `-${hugeMinor}` },
    });

    expect(
      doesBankRuleMatchTransaction(
        makeRule({
          accountFilter: "treasury gbp",
          currencyFilter: "GBP",
          minAmountMinor: "9007199254740995",
          maxAmountMinor: "9007199254740995",
        }),
        hugeTx,
      ),
    ).toBe(true);

    // Off-by-1 minor unit above MAX_SAFE_INTEGER must not match (proves exact bigint comparison).
    expect(
      doesBankRuleMatchTransaction(
        makeRule({
          currencyFilter: "GBP",
          minAmountMinor: "9007199254740996",
        }),
        hugeTx,
      ),
    ).toBe(false);

    // Wrong currency must never match.
    expect(
      doesBankRuleMatchTransaction(
        makeRule({
          currencyFilter: "EUR",
          minAmountMinor: "100",
          maxAmountMinor: "99999999999999999",
        }),
        hugeTx,
      ),
    ).toBe(false);

    // Wrong account must not match.
    expect(doesBankRuleMatchTransaction(makeRule({ accountFilter: "EUR Wallet" }), hugeTx)).toBe(
      false,
    );
  });
});

describe("matchBankRuleForTransaction, planBankRuleMatches & previewBankRuleDraft", () => {
  it("resolves first active matching rule by position, skips paused/archived rules, and respects VAT effective date", () => {
    const rules = [
      makeRule({
        id: "r-paused",
        position: 0,
        enabled: false,
        matchValue: "amazon",
        categoryId: "cat-other",
      }),
      makeRule({
        id: "r-archived",
        position: 1,
        enabled: true,
        categoryArchived: true,
        matchValue: "amazon",
        categoryId: "cat-old",
      }),
      makeRule({
        id: "r-specific",
        position: 2,
        matchValue: "amazon web services",
        categoryId: "cat-subs",
        categoryName: "Subscriptions",
        vatRateId: "uk-rc-20",
      }),
      makeRule({
        id: "r-broad",
        position: 3,
        matchValue: "amazon",
        categoryId: "cat-office",
        categoryName: "Office",
        autoApprove: true,
      }),
    ];

    const awsTx = makeTx({
      description: "AMAZON WEB SERVICES EMEA",
      completedDate: "2026-04-10",
    });
    const preVatAwsTx = makeTx({
      id: "tx-pre-vat",
      description: "AMAZON WEB SERVICES EMEA",
      completedDate: "2025-12-20",
    });

    const vatSettings = { registered: true, effectiveFrom: "2026-01-01" };
    const matched = matchBankRuleForTransaction(awsTx, rules, { vatSettings });
    expect(matched?.rule.id).toBe("r-specific");
    expect(matched?.effectiveVatRateId).toBe("uk-rc-20");
    expect(matched?.vatSkippedForDate).toBe(false);

    // Pre-VAT registration date skips rule VAT and flags vatSkippedForDate so auto-approve never posts illegal VAT.
    const preVatMatch = matchBankRuleForTransaction(preVatAwsTx, rules, { vatSettings });
    expect(preVatMatch?.rule.id).toBe("r-specific");
    expect(preVatMatch?.effectiveVatRateId).toBeNull();
    expect(preVatMatch?.vatSkippedForDate).toBe(true);
  });

  it("excludes locked and already-classified transactions from planBankRuleMatches and splits live preview cleanly", () => {
    const rule = makeRule({ id: "r-vercel", matchValue: "vercel", categoryId: "cat-subs" });
    const txs = [
      makeTx({ id: "tx-open", completedDate: "2026-04-15", reviewable: true }),
      makeTx({ id: "tx-locked", completedDate: "2026-03-10", reviewable: true }),
      makeTx({
        id: "tx-approved",
        completedDate: "2026-04-05",
        reviewable: false,
        expenseCategory: "cat-subs",
      }),
      makeTx({
        id: "tx-incoming",
        completedDate: "2026-04-18",
        type: "TRANSFER",
        amount: { currency: "GBP", minorUnits: "50000" },
        reviewable: false,
      }),
    ];

    const plan = planBankRuleMatches(txs, [rule], [{ id: "cat-subs", name: "Subscriptions" }], {
      lockDate: "2026-03-31",
    });
    expect(plan.matches.map((m) => m.transaction.id)).toEqual(["tx-open"]);
    expect(plan.unreviewedCountByRuleId.get("r-vercel")).toBe(1);

    const preview = previewBankRuleDraft(rule, txs, "2026-03-31");
    expect(preview.unreviewedMatches.map((t) => t.id)).toEqual(["tx-open"]);
    expect(preview.pastMatches.map((t) => t.id)).toEqual(["tx-locked", "tx-approved"]);
  });

  it("suggests clean merchant match values from raw bank descriptions", () => {
    expect(suggestRuleMatchValue("Card payment to VERCEL INC 2026-04-15 *8492")).toBe("vercel inc");
  });

  it("breaks priority ties deterministically by createdAt ASC then id ASC, supports zero bounds, and handles unregistered VAT and untyped inputs", () => {
    const sorted = sortBankRules([
      makeRule({ id: "r-b", position: 1, createdAt: "2026-01-01T00:00:00.000Z" }),
      makeRule({ id: "r-a", position: 1, createdAt: "2026-01-01T00:00:00.000Z" }),
      makeRule({ id: "r-early", position: 1, createdAt: "2025-12-31T23:59:59.000Z" }),
      makeRule({ id: "r-top", position: 0, createdAt: "2026-06-01T00:00:00.000Z" }),
    ]);
    expect(sorted.map((r) => r.id)).toEqual(["r-top", "r-early", "r-a", "r-b"]);

    expect(parseRuleAmountBound("0", "GBP")).toBe("0");
    expect(parseRuleAmountBound("0.00", "GBP")).toBe("0");
    expect(parseRuleAmountBound("0", "JPY")).toBe("0");
    expect(
      doesBankRuleMatchTransaction(
        makeRule({ currencyFilter: "GBP", minAmountMinor: "0", maxAmountMinor: "0" }),
        makeTx({ amount: { currency: "GBP", minorUnits: "0" } }),
      ),
    ).toBe(true);

    // Unregistered VAT skips rule VAT and sets vatSkippedForDate.
    const ruleWithVat = makeRule({ vatRateId: "uk-std-20" });
    const unregisteredMatch = matchBankRuleForTransaction(makeTx(), [ruleWithVat], {
      vatSettings: { registered: false, effectiveFrom: null },
    });
    expect(unregisteredMatch?.effectiveVatRateId).toBeNull();
    expect(unregisteredMatch?.vatSkippedForDate).toBe(true);

    // Rejects whitespace-only and untyped caller inputs cleanly.
    expect(
      normalizeBankRuleInput({
        name: "   ",
        matchValue: "   ",
        categoryId: "cat-subs",
      }).ok,
    ).toBe(false);
    expect(
      normalizeBankRuleInput({
        name: 123 as unknown as string,
        matchValue: "vercel",
        categoryId: "cat-subs",
      }).ok,
    ).toBe(false);
  });
});
