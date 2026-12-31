import type { FxRateInput } from "@ambial/core/fx";
import { createTaxRate } from "@ambial/core/tax";
import { describe, expect, it } from "vitest";
import type { PersonalExpense } from "./personal-expenses";
import {
  buildSupplierHistoryAliases,
  hasClearTopMatch,
  planReceiptAutoMatches,
  suggestExpenseHintsFromReceipts,
  suggestPersonalExpensesForReceipt,
  suggestReceiptsForTransaction,
  suggestTransactionsForReceipt,
} from "./receipt-matching";
import type { Receipt } from "./receipts";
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

describe("direction guards, FX matching, supplier memory, and global 1-to-1 planning", () => {
  it("prevents purchase receipts from matching incoming deposits and matches refund receipts to incoming refunds", () => {
    const purchaseReceipt = makeReceipt({
      id: "rcpt-buy",
      extracted: {
        source: "pdf-text",
        supplier: "Acme Hosting Ltd",
        date: "2026-04-12",
        total: { currency: "GBP", minorUnits: "12000" },
      },
    });
    const refundReceipt = makeReceipt({
      id: "rcpt-refund",
      fileName: "acme_credit_note.pdf",
      extracted: {
        source: "pdf-text",
        documentKind: "refund",
        supplier: "Acme Hosting Ltd",
        date: "2026-04-18",
        total: { currency: "GBP", minorUnits: "4500" },
      },
    });
    const incomingSameAmount = makeTx({
      id: "tx-in",
      type: "TOPUP",
      completedDate: "2026-04-12",
      description: "Acme Hosting Ltd",
      amount: { currency: "GBP", minorUnits: "12000" },
      originalAmount: { currency: "GBP", minorUnits: "12000" },
    });
    const incomingRefund = makeTx({
      id: "tx-refund",
      type: "CARD_REFUND",
      completedDate: "2026-04-19",
      description: "Refund from Acme Hosting",
      amount: { currency: "GBP", minorUnits: "4500" },
      originalAmount: { currency: "GBP", minorUnits: "4500" },
    });
    const outgoingSameRefundAmount = makeTx({
      id: "tx-out-45",
      completedDate: "2026-04-19",
      description: "Acme Hosting",
      amount: { currency: "GBP", minorUnits: "-4500" },
      originalAmount: { currency: "GBP", minorUnits: "-4500" },
    });

    expect(suggestTransactionsForReceipt(purchaseReceipt, [incomingSameAmount])).toEqual([]);
    const refundMatches = suggestTransactionsForReceipt(refundReceipt, [
      outgoingSameRefundAmount,
      incomingRefund,
    ]);
    expect(refundMatches.map((m) => m.transaction.id)).toEqual(["tx-refund"]);
  });

  it("excludes dividend, tax-payment, and matched-invoice transactions from receipt matching", () => {
    const receipt = makeReceipt();
    const dividendTx = makeTx({
      id: "tx-div",
      treatment: {
        id: "tr-div",
        kind: "dividend",
        category: null,
        categoryName: null,
        note: null,
        amount: { currency: "GBP", minorUnits: "12000" },
        approvedAt: "2026-04-14T12:00:00Z",
      },
    });
    const taxTx = makeTx({
      id: "tx-tax",
      treatment: {
        id: "tr-tax",
        kind: "tax-payment",
        category: null,
        categoryName: null,
        note: null,
        amount: { currency: "GBP", minorUnits: "12000" },
        approvedAt: "2026-04-14T12:00:00Z",
      },
    });
    const matchedInvoiceTx = makeTx({
      id: "tx-inv",
      matchedInvoice: { id: "inv-1", number: "INV-001" },
    });
    expect(suggestTransactionsForReceipt(receipt, [dividendTx, taxTx, matchedInvoiceTx])).toEqual(
      [],
    );
  });

  it("scores settlement shortly after receipt date higher than before and penalises far-negative deltas", () => {
    const receipt = makeReceipt({
      extracted: {
        source: "pdf-text",
        supplier: "Acme Hosting",
        date: "2026-04-12",
        total: { currency: "GBP", minorUnits: "12000" },
      },
    });
    const after2d = makeTx({ id: "tx-after", completedDate: "2026-04-14" });
    const before2d = makeTx({ id: "tx-before", completedDate: "2026-04-10" });
    const before20d = makeTx({ id: "tx-way-before", completedDate: "2026-03-23" });

    const ranked = suggestTransactionsForReceipt(receipt, [before20d, before2d, after2d]);
    expect(ranked.map((item) => item.transaction.id)).toEqual([
      "tx-after",
      "tx-before",
      "tx-way-before",
    ]);
    expect((ranked[0]?.score ?? 0) > (ranked[1]?.score ?? 0)).toBe(true);
    expect((ranked[1]?.score ?? 0) - (ranked[2]?.score ?? 0)).toBeGreaterThanOrEqual(40);
  });

  it("matches foreign-currency receipts against settled home-currency debits within 3% FX spread only with corroboration", () => {
    const fxRates: FxRateInput[] = [{ date: "2026-05-04", from: "USD", to: "GBP", rate: "0.78" }];
    const usdReceipt = makeReceipt({
      id: "rcpt-usd",
      fileName: "northstar_may.pdf",
      extracted: {
        source: "pdf-text",
        supplier: "Northstar Cloud Inc",
        date: "2026-05-03",
        total: { currency: "USD", minorUnits: "2000" }, // ~$20 -> £15.60 mid-market
      },
    });
    // Settled in GBP with ~1.4% card FX spread (£15.82) and originalAmount also GBP (no foreign metadata).
    const gbpSettledMatch = makeTx({
      id: "tx-gbp-settled",
      completedDate: "2026-05-04",
      description: "NORTHSTAR CLOUD",
      amount: { currency: "GBP", minorUnits: "-1582" },
      originalAmount: { currency: "GBP", minorUnits: "-1582" },
    });
    // Unrelated merchant with exact same GBP amount must NOT match via FX estimate alone.
    const uncorroborated = makeTx({
      id: "tx-unrelated",
      completedDate: "2026-05-04",
      description: "Local Bakery",
      amount: { currency: "GBP", minorUnits: "-1560" },
      originalAmount: { currency: "GBP", minorUnits: "-1560" },
    });
    // Spread > 3% (£17.00 vs £15.60 = +8.9%) must NOT get fx-amount-estimate.
    const outsideSpread = makeTx({
      id: "tx-wide-spread",
      completedDate: "2026-05-04",
      description: "NORTHSTAR CLOUD",
      amount: { currency: "GBP", minorUnits: "-1700" },
      originalAmount: { currency: "GBP", minorUnits: "-1700" },
    });

    const matches = suggestTransactionsForReceipt(
      usdReceipt,
      [uncorroborated, outsideSpread, gbpSettledMatch],
      { fxRates },
    );
    expect(matches[0]?.transaction.id).toBe("tx-gbp-settled");
    expect(matches[0]?.reasons).toContain("fx-amount-estimate");
    expect(matches.some((m) => m.transaction.id === "tx-unrelated")).toBe(false);
    expect(matches.find((m) => m.transaction.id === "tx-wide-spread")?.reasons ?? []).not.toContain(
      "fx-amount-estimate",
    );

    // Exact 300 bps boundary (3.00% = £103.00 on £100.00 expected) passes; 301 bps (£103.01) does not.
    const boundaryRates: FxRateInput[] = [
      { date: "2026-05-04", from: "JPY", to: "GBP", rate: "0.005" }, // JPY 20,000 -> GBP 100.00
    ];
    const jpyReceipt = makeReceipt({
      id: "rcpt-jpy",
      extracted: {
        source: "pdf-text",
        supplier: "Tokyo Cloud",
        date: "2026-05-04",
        total: { currency: "JPY", minorUnits: "20000" },
      },
    });
    const at300Bps = makeTx({
      id: "tx-300bps",
      completedDate: "2026-05-04",
      description: "Tokyo Cloud",
      amount: { currency: "GBP", minorUnits: "-10300" },
      originalAmount: { currency: "GBP", minorUnits: "-10300" },
    });
    const at301Bps = makeTx({
      id: "tx-301bps",
      completedDate: "2026-05-04",
      description: "Tokyo Cloud",
      amount: { currency: "GBP", minorUnits: "-10301" },
      originalAmount: { currency: "GBP", minorUnits: "-10301" },
    });
    const boundaryMatches = suggestTransactionsForReceipt(jpyReceipt, [at301Bps, at300Bps], {
      fxRates: boundaryRates,
    });
    expect(boundaryMatches.find((m) => m.transaction.id === "tx-300bps")?.reasons).toContain(
      "fx-amount-estimate",
    );
    expect(
      boundaryMatches.find((m) => m.transaction.id === "tx-301bps")?.reasons ?? [],
    ).not.toContain("fx-amount-estimate");
  });

  it("ignores payment-rail words and tokens shared across distinct suppliers when learning aliases", () => {
    const txA = makeTx({ id: "tx-a", description: "PAYPAL LONDON SHAREDHUB ALPHA99" });
    const txB = makeTx({ id: "tx-b", description: "PAYPAL LONDON SHAREDHUB BETA88" });
    const rA = makeReceipt({
      id: "r-a",
      transactionId: "tx-a",
      extracted: { source: "pdf-text", supplier: "Alpha Corp" },
    });
    const rB = makeReceipt({
      id: "r-b",
      transactionId: "tx-b",
      extracted: { source: "pdf-text", supplier: "Beta Corp" },
    });
    const aliases = buildSupplierHistoryAliases([rA, rB], [txA, txB]);
    expect(aliases.get("alpha")?.has("alpha99")).toBe(true);
    expect(aliases.get("alpha")?.has("sharedhub")).toBe(false);
    expect(aliases.get("alpha")?.has("paypal")).toBe(false);
    expect(aliases.get("alpha")?.has("london")).toBe(false);
  });

  it("learns historical supplier aliases from previously linked receipts", () => {
    const oldTx = makeTx({
      id: "tx-old",
      completedDate: "2026-03-04",
      description: "CARD PAYMENT HTZDE991",
      amount: { currency: "GBP", minorUnits: "-1200" },
      originalAmount: { currency: "GBP", minorUnits: "-1200" },
    });
    const oldReceipt = makeReceipt({
      id: "rcpt-old",
      transactionId: "tx-old",
      extracted: {
        source: "pdf-text",
        supplier: "Hetzner Online GmbH",
        date: "2026-03-04",
        total: { currency: "GBP", minorUnits: "1200" },
      },
    });
    const newTx = makeTx({
      id: "tx-new",
      completedDate: "2026-04-04",
      description: "CARD PAYMENT HTZDE991",
      amount: { currency: "GBP", minorUnits: "-1200" },
      originalAmount: { currency: "GBP", minorUnits: "-1200" },
    });
    const newReceipt = makeReceipt({
      id: "rcpt-new",
      fileName: "invoice_april.pdf",
      extracted: {
        source: "pdf-text",
        supplier: "Hetzner Online GmbH",
        date: "2026-04-04",
        total: { currency: "GBP", minorUnits: "1200" },
      },
    });

    const aliases = buildSupplierHistoryAliases([oldReceipt, newReceipt], [oldTx, newTx]);
    expect(aliases.get("hetzner")?.has("htzde991")).toBe(true);

    const plan = planReceiptAutoMatches([oldReceipt, newReceipt], [oldTx, newTx]);
    expect(plan.clearMatches).toHaveLength(1);
    expect(plan.clearMatches[0]?.receipt.id).toBe("rcpt-new");
    expect(plan.clearMatches[0]?.transaction.id).toBe("tx-new");
    expect(plan.clearMatches[0]?.reasons).toContain("previous-vendor-link");
  });

  it("solves global 1-to-1 matching across recurring bills, refuses ambiguous ties, and respects dismissals", () => {
    const marReceipt = makeReceipt({
      id: "rcpt-mar",
      extracted: {
        source: "pdf-text",
        supplier: "Acme Hosting",
        date: "2026-03-01",
        total: { currency: "GBP", minorUnits: "1200" },
      },
    });
    const aprReceipt = makeReceipt({
      id: "rcpt-apr",
      extracted: {
        source: "pdf-text",
        supplier: "Acme Hosting",
        date: "2026-04-01",
        total: { currency: "GBP", minorUnits: "1200" },
      },
    });
    const marTx = makeTx({
      id: "tx-mar",
      completedDate: "2026-03-02",
      description: "Acme Hosting",
      amount: { currency: "GBP", minorUnits: "-1200" },
      originalAmount: { currency: "GBP", minorUnits: "-1200" },
    });
    const aprTx = makeTx({
      id: "tx-apr",
      completedDate: "2026-04-02",
      description: "Acme Hosting",
      amount: { currency: "GBP", minorUnits: "-1200" },
      originalAmount: { currency: "GBP", minorUnits: "-1200" },
    });

    const plan = planReceiptAutoMatches([marReceipt, aprReceipt], [marTx, aprTx]);
    expect(plan.clearMatches).toHaveLength(2);
    expect(new Map(plan.clearMatches.map((m) => [m.receipt.id, m.transaction.id]))).toEqual(
      new Map([
        ["rcpt-mar", "tx-mar"],
        ["rcpt-apr", "tx-apr"],
      ]),
    );

    // Dismissing rcpt-mar -> tx-mar removes it from the plan without disturbing rcpt-apr -> tx-apr.
    const afterDismiss = planReceiptAutoMatches([marReceipt, aprReceipt], [marTx, aprTx], {
      dismissals: [
        { receiptId: "rcpt-mar", transactionId: "tx-mar", dismissedAt: "2026-04-05T00:00:00Z" },
      ],
    });
    expect(
      afterDismiss.byReceiptId.get("rcpt-mar")?.some((s) => s.transaction.id === "tx-mar"),
    ).toBeFalsy();
    expect(afterDismiss.clearMatches.map((m) => m.receipt.id)).toEqual(["rcpt-apr"]);

    // Two identical receipts on the exact same day competing for one transaction must NOT be marked clear.
    const dupA = makeReceipt({ id: "rcpt-dup-a", fileName: "a.pdf" });
    const dupB = makeReceipt({ id: "rcpt-dup-b", fileName: "b.pdf" });
    const singleTx = makeTx({ id: "tx-single", completedDate: "2026-04-12" });
    const tiePlan = planReceiptAutoMatches([dupA, dupB], [singleTx]);
    expect(tiePlan.matches).toHaveLength(1);
    expect(tiePlan.matches[0]?.clear).toBe(false);
    expect(tiePlan.clearMatches).toHaveLength(0);

    // Global 1-to-1 optimality outperforms greedy: rFlex fits txPrimary (same day) and txSecondary (+2d),
    // while rStrict only fits txPrimary (reference match). Optimal assigns rStrict->txPrimary and rFlex->txSecondary.
    const rFlex = makeReceipt({
      id: "rcpt-flex",
      fileName: "flex.pdf",
      extracted: {
        source: "pdf-text",
        supplier: "Cloud Host",
        date: "2026-06-10",
        total: { currency: "GBP", minorUnits: "5000" },
      },
    });
    const rStrict = makeReceipt({
      id: "rcpt-strict",
      fileName: "strict.pdf",
      extracted: {
        source: "pdf-text",
        supplier: "Design Tools",
        date: "2026-06-10",
        total: { currency: "GBP", minorUnits: "5000" },
        reference: "REF-STRICT-1",
      },
    });
    const txPrimary = makeTx({
      id: "tx-primary",
      completedDate: "2026-06-10",
      description: "Cloud Host",
      reference: "REF-STRICT-1",
      amount: { currency: "GBP", minorUnits: "-5000" },
      originalAmount: { currency: "GBP", minorUnits: "-5000" },
    });
    const txSecondary = makeTx({
      id: "tx-secondary",
      completedDate: "2026-06-12",
      description: "Cloud Host",
      reference: "",
      amount: { currency: "GBP", minorUnits: "-5000" },
      originalAmount: { currency: "GBP", minorUnits: "-5000" },
    });
    const globalPlan = planReceiptAutoMatches([rFlex, rStrict], [txPrimary, txSecondary]);
    expect(new Map(globalPlan.matches.map((m) => [m.receipt.id, m.transaction.id]))).toEqual(
      new Map([
        ["rcpt-flex", "tx-secondary"],
        ["rcpt-strict", "tx-primary"],
      ]),
    );
  });

  it("suggests matching unlinked personal expenses and ignores reversed ones", () => {
    const receipt = makeReceipt({
      id: "rcpt-p",
      extracted: {
        source: "pdf-text",
        supplier: "Trainline",
        date: "2026-04-10",
        total: { currency: "GBP", minorUnits: "4850" },
      },
    });
    const expenses: PersonalExpense[] = [
      {
        id: "pe-active",
        date: "2026-04-10",
        supplier: "Trainline",
        category: "travel",
        categoryName: "Travel",
        purpose: "Client meeting",
        amount: { currency: "GBP", minorUnits: "4850" },
        paidByName: "Founder",
        reversal: null,
      },
      {
        id: "pe-reversed",
        date: "2026-04-10",
        supplier: "Trainline",
        category: "travel",
        categoryName: "Travel",
        purpose: "Duplicate",
        amount: { currency: "GBP", minorUnits: "4850" },
        paidByName: "Founder",
        reversal: {
          reversedAt: "2026-04-11T01:00:00Z",
          reversedByName: "Founder",
          reason: "Duplicate",
        },
      },
    ];

    const matches = suggestPersonalExpensesForReceipt(receipt, expenses);
    expect(matches.map((m) => m.expense.id)).toEqual(["pe-active"]);
    expect(matches[0]?.reasons).toEqual(
      expect.arrayContaining(["exact-amount", "same-date", "vendor-match"]),
    );
  });

  it("suggests VAT rate and supplier description hints accurately, skipping 0% rates when receipt VAT is non-zero", () => {
    const zero0 = createTaxRate({
      id: "uk-zero-0",
      code: "ZERO0",
      name: "Zero 0%",
      percentage: "0",
      treatment: "zero",
    });
    const std20 = createTaxRate({
      id: "uk-std-20",
      code: "STD20",
      name: "Standard 20%",
      percentage: "20",
      treatment: "standard",
    });
    const red5 = createTaxRate({
      id: "uk-red-5",
      code: "RED5",
      name: "Reduced 5%",
      percentage: "5",
      treatment: "reduced",
    });
    const tx = makeTx({
      id: "tx-vat",
      amount: { currency: "GBP", minorUnits: "-12000" },
      expenseAmount: { currency: "GBP", minorUnits: "12000" },
    });
    const linkedReceipt = makeReceipt({
      id: "rcpt-vat",
      transactionId: "tx-vat",
      extracted: {
        source: "pdf-text",
        supplier: "Acme Hosting Ltd",
        total: { currency: "GBP", minorUnits: "12000" },
        vat: { currency: "GBP", minorUnits: "2000" },
      },
    });
    expect(suggestExpenseHintsFromReceipts(tx, [linkedReceipt], [zero0, red5, std20])).toEqual({
      vatRateId: "uk-std-20",
      description: "Acme Hosting Ltd",
    });

    // Small £0.06 expense with 1p VAT must pick STD20 (1p), not ZERO0 (0p within ±1p).
    const smallTx = makeTx({
      id: "tx-small",
      amount: { currency: "GBP", minorUnits: "-6" },
      expenseAmount: { currency: "GBP", minorUnits: "6" },
    });
    const smallReceipt = makeReceipt({
      id: "rcpt-small",
      transactionId: "tx-small",
      extracted: {
        source: "pdf-text",
        supplier: "Tiny Vendor",
        total: { currency: "GBP", minorUnits: "6" },
        vat: { currency: "GBP", minorUnits: "1" },
      },
    });
    expect(suggestExpenseHintsFromReceipts(smallTx, [smallReceipt], [zero0, std20])).toEqual({
      vatRateId: "uk-std-20",
      description: "Tiny Vendor",
    });

    // Receipt whose total disagrees with expense amount must not prefill a misleading VAT rate.
    const mismatchedReceipt = makeReceipt({
      id: "rcpt-mismatch",
      transactionId: "tx-vat",
      extracted: {
        source: "pdf-text",
        supplier: "Other Vendor",
        total: { currency: "GBP", minorUnits: "6000" },
        vat: { currency: "GBP", minorUnits: "1000" },
      },
    });
    expect(suggestExpenseHintsFromReceipts(tx, [mismatchedReceipt], [std20])).toEqual({
      description: "Other Vendor",
    });
  });
});
