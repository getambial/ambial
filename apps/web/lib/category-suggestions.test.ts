import { describe, expect, it } from "vitest";
import {
  buildMerchantCategoryHistory,
  normalizeMerchantKey,
  suggestCategoryForSelection,
  suggestCategoryForTransaction,
} from "./category-suggestions";
import type { ExpenseCategoryChoice } from "./expenses";
import type { ImportedStatementRow } from "./statement-import";

const categories: ExpenseCategoryChoice[] = [
  { id: "software", name: "Software & subscriptions" },
  { id: "travel", name: "Travel" },
  { id: "office", name: "Office costs" },
];

function row(description: string, expenseCategory?: string): ImportedStatementRow {
  const id = crypto.randomUUID();
  return {
    id,
    rowNumber: 1,
    transactionId: id,
    provider: "revolut",
    importedAt: "2026-04-01T10:00:00.000Z",
    account: "Main GBP",
    type: "CARD_PAYMENT",
    completedDate: "2026-04-01",
    description,
    reference: "",
    amount: { currency: "GBP", minorUnits: "-2000" },
    paymentAmount: { currency: "GBP", minorUnits: "-2000" },
    originalAmount: { currency: "GBP", minorUnits: "-2000" },
    fee: { currency: "GBP", minorUnits: "0" },
    exchangeRate: null,
    balance: { currency: "GBP", minorUnits: "100000" },
    evidenceHash: "hash",
    expenseCategory: expenseCategory ?? null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: { currency: "GBP", minorUnits: "2000" },
    reviewable: !expenseCategory,
  };
}

describe("normalizeMerchantKey", () => {
  it("normalises prefixes, embedded dates, card numbers and references to one stable key", () => {
    expect(normalizeMerchantKey("Card payment to HETZNER ONLINE *4821 2026-03-01")).toBe(
      "hetzner online",
    );
    expect(normalizeMerchantKey("HETZNER ONLINE #99102")).toBe("hetzner online");
    expect(normalizeMerchantKey("To Hetzner Online 14/04/2026")).toBe("hetzner online");
    expect(normalizeMerchantKey("Direct debit to Hetzner Online 0041928")).toBe("hetzner online");
  });
});

describe("merchant category suggestions", () => {
  it("suggests a category when historical approved expenses reach >= 60% consensus", () => {
    const history = buildMerchantCategoryHistory(
      [
        row("Card payment to HETZNER ONLINE *1111", "software"),
        row("Card payment to HETZNER ONLINE *2222", "software"),
        row("Card payment to HETZNER ONLINE *3333", "software"),
        row("Card payment to HETZNER ONLINE *4444", "office"),
        row("Card payment to HETZNER ONLINE *5555", "office"),
      ],
      categories,
    );

    const pending = row("Card payment to HETZNER ONLINE *6666");
    expect(suggestCategoryForTransaction(pending, history)).toEqual({
      categoryId: "software",
      categoryName: "Software & subscriptions",
      matchCount: 3,
      totalCount: 5,
    });
  });

  it("refuses to suggest on ties, sub-60% splits, archived categories, or already-approved rows", () => {
    const history = buildMerchantCategoryHistory(
      [
        row("Split Merchant", "software"),
        row("Split Merchant", "office"),
        row("Three Way", "software"),
        row("Three Way", "software"),
        row("Three Way", "office"),
        row("Three Way", "travel"),
        row("Archived Merchant", "deleted-category"),
      ],
      categories,
    );

    expect(suggestCategoryForTransaction(row("Split Merchant"), history)).toBeNull();
    expect(suggestCategoryForTransaction(row("Three Way"), history)).toBeNull();
    expect(suggestCategoryForTransaction(row("Archived Merchant"), history)).toBeNull();
    expect(suggestCategoryForTransaction(row("Already Approved", "travel"), history)).toBeNull();
  });

  it("suggests a bulk category only when all matched rows agree on the same category", () => {
    const history = buildMerchantCategoryHistory(
      [
        row("Hetzner Online", "software"),
        row("Linear App", "software"),
        row("Trainline", "travel"),
      ],
      categories,
    );

    expect(
      suggestCategoryForSelection(
        [row("Hetzner Online #1"), row("Linear App #2"), row("Brand New Vendor")],
        history,
      )?.categoryId,
    ).toBe("software");

    expect(
      suggestCategoryForSelection([row("Hetzner Online #1"), row("Trainline #2")], history),
    ).toBeNull();
  });
});
