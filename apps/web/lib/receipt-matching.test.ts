import { describe, expect, it } from "vitest";
import type { Receipt } from "./receipts";
import {
  hasClearTopMatch,
  suggestReceiptsForTransaction,
  suggestTransactionsForReceipt,
} from "./receipt-matching";
import type { ImportedStatementRow } from "./statement-import";

function makeTx(overrides: Partial<ImportedStatementRow> & { id: string }): ImportedStatementRow {
  return {
    rowNumber: 1,
    transactionId: overrides.id,
    provider: "revolut",
    importedAt: "2026-04-15T10:00:00.000Z",
    account: "Main GBP",
    type: "CARD_PAYMENT",
    completedDate: "2026-04-14",
    description: "Card payment to Acme Hosting",
    reference: "",
    amount: { currency: "GBP", minorUnits: "-12000" },
    paymentAmount: { currency: "GBP", minorUnits: "-12000" },
    originalAmount: { currency: "GBP", minorUnits: "-12000" },
    fee: { currency: "GBP", minorUnits: "0" },
    exchangeRate: null,
    balance: { currency: "GBP", minorUnits: "500000" },
    evidenceHash: `hash-${overrides.id}`,
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    reviewable: true,
    expenseAmount: { currency: "GBP", minorUnits: "12000" },
    ...overrides,
  };
}

function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    id: "rcpt-1",
    fileName: "acme_hosting_2026-04-12.pdf",
    contentType: "application/pdf",
    uploadedAt: "2026-04-15T10:00:00.000Z",
    transactionId: null,
    personalExpenseId: null,
    extracted: {
      source: "pdf-text",
      supplier: "Acme Hosting Ltd",
      date: "2026-04-12",
      total: { currency: "GBP", minorUnits: "12000" },
      reference: "INV-2026-0412",
    },
    ...overrides,
  };
}

describe("suggestTransactionsForReceipt", () => {
  it("ranks an exact amount, nearby settlement date, and vendor match first with clear separation", () => {
    const receipt = makeReceipt();
    const target = makeTx({
      id: "tx-target",
      completedDate: "2026-04-14",
      description: "Card payment to Acme Hosting",
      amount: { currency: "GBP", minorUnits: "-12000" },
      originalAmount: { currency: "GBP", minorUnits: "-12000" },
    });
    const staleRecurring = makeTx({
      id: "tx-stale",
      completedDate: "2026-01-12",
      description: "Card payment to Acme Hosting",
      amount: { currency: "GBP", minorUnits: "-12000" },
      originalAmount: { currency: "GBP", minorUnits: "-12000" },
    });
    const unrelated = makeTx({
      id: "tx-other",
      completedDate: "2026-04-12",
      description: "Coffee Shop",
      amount: { currency: "GBP", minorUnits: "-450" },
      originalAmount: { currency: "GBP", minorUnits: "-450" },
    });

    const suggestions = suggestTransactionsForReceipt(receipt, [unrelated, staleRecurring, target]);

    expect(suggestions[0]?.transaction.id).toBe("tx-target");
    expect(suggestions[0]?.reasons).toEqual(
      expect.arrayContaining(["exact-amount", "nearby-date", "vendor-match"]),
    );
    expect(suggestions.some((item) => item.transaction.id === "tx-other")).toBe(false);
    expect(hasClearTopMatch(suggestions)).toBe(true);
  });

  it("matches a foreign-currency receipt total against the transaction originalAmount", () => {
    const receipt = makeReceipt({
      fileName: "northstar_usd.pdf",
      extracted: {
        source: "pdf-text",
        supplier: "Northstar Cloud Inc",
        date: "2026-05-03",
        total: { currency: "USD", minorUnits: "2000" },
      },
    });
    const fxCardPayment = makeTx({
      id: "tx-fx",
      completedDate: "2026-05-04",
      description: "Northstar Cloud",
      amount: { currency: "GBP", minorUnits: "-1582" },
      originalAmount: { currency: "USD", minorUnits: "-2000" },
    });

    const suggestions = suggestTransactionsForReceipt(receipt, [fxCardPayment]);

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.transaction.id).toBe("tx-fx");
    expect(suggestions[0]?.reasons).toContain("exact-amount");
    expect(hasClearTopMatch(suggestions)).toBe(true);
  });

  it("uses reference matches to separate two identical-amount payments on the same date", () => {
    const receipt = makeReceipt({
      extracted: {
        source: "pdf-text",
        supplier: "Acme Hosting Ltd",
        date: "2026-04-12",
        total: { currency: "GBP", minorUnits: "12000" },
        reference: "INV-2026-0412",
      },
    });
    const withoutRef = makeTx({
      id: "tx-1",
      completedDate: "2026-04-12",
      description: "Acme Hosting",
      reference: "",
    });
    const withRef = makeTx({
      id: "tx-2",
      completedDate: "2026-04-12",
      description: "Acme Hosting",
      reference: "Payment INV-2026-0412",
    });

    const suggestions = suggestTransactionsForReceipt(receipt, [withoutRef, withRef]);

    expect(suggestions[0]?.transaction.id).toBe("tx-2");
    expect(suggestions[0]?.reasons).toContain("reference-match");
    expect(hasClearTopMatch(suggestions)).toBe(true);
  });

  it("returns false for hasClearTopMatch when two identical transactions tie", () => {
    const receipt = makeReceipt({
      extracted: {
        source: "pdf-text",
        supplier: "Acme Hosting Ltd",
        date: "2026-04-12",
        total: { currency: "GBP", minorUnits: "12000" },
      },
    });
    const first = makeTx({ id: "tx-a", completedDate: "2026-04-12", description: "Acme Hosting" });
    const second = makeTx({ id: "tx-b", completedDate: "2026-04-12", description: "Acme Hosting" });

    const suggestions = suggestTransactionsForReceipt(receipt, [first, second]);

    expect(suggestions).toHaveLength(2);
    expect(hasClearTopMatch(suggestions)).toBe(false);
  });

  it("excludes already-linked transactions, currency exchanges, and bare date-only coincidences", () => {
    const receipt = makeReceipt({
      fileName: "scan_2026-04-12.png",
      extracted: {
        source: "filename",
        date: "2026-04-12",
      },
    });
    const linked = makeTx({ id: "tx-linked", completedDate: "2026-04-12" });
    const exchange = makeTx({
      id: "tx-fx-leg",
      type: "EXCHANGE",
      completedDate: "2026-04-12",
    });
    const sameDateOnly = makeTx({
      id: "tx-coincidence",
      completedDate: "2026-04-12",
      description: "Unrelated Merchant",
    });

    const suggestions = suggestTransactionsForReceipt(
      receipt,
      [linked, exchange, sameDateOnly],
      new Set(["tx-linked"]),
    );

    expect(suggestions).toEqual([]);
  });
});

describe("suggestReceiptsForTransaction", () => {
  it("ranks unmatched matching receipts for a transaction and excludes already-linked receipts", () => {
    const tx = makeTx({
      id: "tx-fx",
      completedDate: "2026-05-04",
      description: "Northstar Cloud",
      amount: { currency: "GBP", minorUnits: "-1582" },
      originalAmount: { currency: "USD", minorUnits: "-2000" },
    });
    const matching = makeReceipt({
      id: "rcpt-match",
      fileName: "northstar_may.pdf",
      extracted: {
        source: "pdf-text",
        supplier: "Northstar Cloud Inc",
        date: "2026-05-03",
        total: { currency: "USD", minorUnits: "2000" },
      },
    });
    const alreadyLinked = makeReceipt({
      id: "rcpt-linked",
      transactionId: "tx-other",
      extracted: {
        source: "pdf-text",
        supplier: "Northstar Cloud Inc",
        date: "2026-05-03",
        total: { currency: "USD", minorUnits: "2000" },
      },
    });
    const unrelated = makeReceipt({
      id: "rcpt-unrelated",
      fileName: "coffee.pdf",
      extracted: {
        source: "pdf-text",
        supplier: "Coffee Shop",
        date: "2026-05-04",
        total: { currency: "GBP", minorUnits: "450" },
      },
    });

    const suggestions = suggestReceiptsForTransaction(tx, [unrelated, alreadyLinked, matching]);

    expect(suggestions.map((item) => item.receipt.id)).toEqual(["rcpt-match"]);
    expect(suggestions[0]?.reasons).toEqual(
      expect.arrayContaining(["exact-amount", "nearby-date", "vendor-match"]),
    );
    expect(hasClearTopMatch(suggestions)).toBe(true);
  });
});
