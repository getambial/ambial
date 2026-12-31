import { describe, expect, it } from "vitest";
import { type BalanceEvent, balanceSheet } from "./index.js";

function event(
  kind: BalanceEvent["kind"],
  minorUnits: string,
  id: string,
  identity: Pick<BalanceEvent, "payerId" | "walletId"> = {},
): BalanceEvent {
  return {
    kind,
    amount: { currency: "GBP", minorUnits },
    source: {
      kind: kind === "invoice" || kind === "personal-expense" ? kind : "transaction",
      id,
      label: `Evidence ${id}`,
      date: "2026-01-01",
    },
    ...identity,
  };
}

function totals(events: BalanceEvent[]) {
  const lines = balanceSheet(events, "GBP");
  for (const line of lines) {
    expect(line.amount.currency).toBe("GBP");
    expect(line.entries.reduce((total, entry) => total + BigInt(entry.amount.minorUnits), 0n)).toBe(
      BigInt(line.amount.minorUnits),
    );
    expect(line.entries.every((entry) => entry.amount.currency === "GBP")).toBe(true);
  }
  return Object.fromEntries(lines.map((line) => [line.account, line.amount.minorUnits]));
}

describe("balanceSheet", () => {
  it("keeps a founder advance out of earnings and deducts a repayment from the amount owed", () => {
    const events = [
      event("advance", "5000", "advance"),
      event("bank-expense", "700", "expense"),
      event("repayment", "2000", "repayment"),
    ];
    expect(totals(events)).toEqual({ cash: "2300", "director-payable": "3000", earnings: "-700" });
    expect(balanceSheet(events, "GBP").find((line) => line.account === "cash")?.entries).toEqual([
      { source: events[0]?.source, amount: { currency: "GBP", minorUnits: "5000" } },
      { source: events[1]?.source, amount: { currency: "GBP", minorUnits: "-700" } },
      { source: events[2]?.source, amount: { currency: "GBP", minorUnits: "-2000" } },
    ]);
  });

  it("recognises invoice earnings once and retains settlement evidence on cleared receivables", () => {
    expect(
      totals([event("invoice", "12345", "invoice"), event("invoice-payment", "12345", "payment")]),
    ).toEqual({ cash: "12345", receivables: "0", earnings: "12345" });
    expect(totals([event("invoice", "12345", "unpaid")])).toEqual({
      receivables: "12345",
      earnings: "12345",
    });
  });

  it("records personal expenses without inventing a wallet debit", () => {
    expect(totals([event("personal-expense", "4200", "personal", { payerId: "founder" })])).toEqual(
      {
        "director-payable": "4200",
        earnings: "-4200",
      },
    );
  });

  it("separates money owed by one payer from money owed to another", () => {
    const events = [
      event("advance", "10000", "advance-a", { payerId: "a" }),
      event("personal-expense", "1000", "expense-a", { payerId: "a" }),
      event("repayment", "3000", "repay-a", { payerId: "a" }),
      event("repayment", "2000", "repay-b", { payerId: "b" }),
    ];
    expect(totals(events)).toEqual({
      cash: "5000",
      "director-receivable": "2000",
      "director-payable": "8000",
      earnings: "-1000",
    });
    expect(
      balanceSheet(events, "GBP")
        .find((line) => line.account === "director-receivable")
        ?.entries.map((entry) => [entry.source.id, entry.amount.minorUnits]),
    ).toEqual([["repay-b", "2000"]]);
  });

  it("shows an overdrawn wallet separately from cash held in another wallet", () => {
    const events = [
      event("advance", "10000", "funded", { walletId: "funded" }),
      event("bank-expense", "3000", "overdrawn", { walletId: "overdrawn" }),
    ];
    expect(totals(events)).toEqual({
      cash: "10000",
      "director-payable": "10000",
      earnings: "-3000",
      overdraft: "3000",
    });
    expect(
      balanceSheet(events, "GBP").find((line) => line.account === "overdraft")?.entries,
    ).toEqual([{ source: events[1]?.source, amount: { currency: "GBP", minorUnits: "3000" } }]);
  });

  it("reverses every contribution when a repayment exceeds the same payer's advance", () => {
    const events = [event("advance", "100", "advance"), event("repayment", "300", "repayment")];
    expect(totals(events)).toEqual({ "director-receivable": "200", overdraft: "200" });
    expect(
      balanceSheet(events, "GBP").map((line) =>
        line.entries.map((entry) => [entry.source.id, entry.amount.minorUnits]),
      ),
    ).toEqual([
      [
        ["advance", "-100"],
        ["repayment", "300"],
      ],
      [
        ["advance", "-100"],
        ["repayment", "300"],
      ],
    ]);
  });

  it("retains zero-balance activity and returns no accounts without activity", () => {
    const events = [event("advance", "100", "advance"), event("repayment", "100", "repayment")];
    expect(totals(events)).toEqual({ cash: "0", "director-payable": "0" });
    expect(balanceSheet(events, "GBP").every((line) => line.entries.length === 2)).toBe(true);
    expect(balanceSheet([], "EUR")).toEqual([]);
  });

  it("calculates amounts beyond the safe integer range without rounding or mutating inputs", () => {
    const events = [
      event("advance", "900719925474099300", "large"),
      event("bank-expense", "1", "cent"),
    ];
    const original = structuredClone(events);
    expect(totals(events)).toEqual({
      cash: "900719925474099299",
      "director-payable": "900719925474099300",
      earnings: "-1",
    });
    expect(events).toEqual(original);
  });

  it("rejects events in another currency rather than combining them", () => {
    const gbp = event("advance", "100", "gbp");
    const eur = {
      ...event("advance", "100", "eur"),
      amount: { currency: "EUR", minorUnits: "100" },
    } as const;
    expect(() => balanceSheet([gbp, eur], "GBP")).toThrow(/requested currency/);
    expect(() => balanceSheet([gbp], "EUR")).toThrow(/requested currency/);
  });

  it.each(["0", "-1"])("rejects nonpositive event amount %s", (amount) => {
    expect(() => balanceSheet([event("advance", amount, "invalid")], "GBP")).toThrow(/positive/);
  });

  it("rejects malformed minor units", () => {
    expect(() => balanceSheet([event("invoice", "1.5", "invalid")], "GBP")).toThrow(
      /canonical integer/,
    );
  });

  it("rejects unsupported event kinds supplied by JavaScript consumers", () => {
    const unsupported = {
      ...event("advance", "100", "unsupported"),
      kind: "unsupported" as BalanceEvent["kind"],
    };
    expect(() => balanceSheet([unsupported], "GBP")).toThrow(/Unsupported balance sheet event/);
  });

  it("balances expense refunds, other income, dividends and tax payments", () => {
    const lines = balanceSheet(
      [
        event("other-income", "50000", "interest"),
        event("bank-expense", "10000", "hosting"),
        event("expense-refund", "2500", "refund"),
        event("dividend", "15000", "dividend"),
        event("tax-payment", "5000", "hmrc"),
      ],
      "GBP",
    );
    expect(lines.find((line) => line.account === "cash")?.amount).toEqual({
      currency: "GBP",
      minorUnits: "22500",
    });
    expect(lines.find((line) => line.account === "earnings")?.amount).toEqual({
      currency: "GBP",
      minorUnits: "22500",
    });
  });

  it("balances opening cash, overdrafts and director loan balances accurately", () => {
    const lines = balanceSheet(
      [
        {
          kind: "opening-cash",
          amount: { currency: "GBP", minorUnits: "450000" },
          walletId: "main-gbp",
          source: {
            kind: "opening-balance",
            id: "ob-cash",
            label: "Opening Main",
            date: "2026-03-31",
          },
        },
        {
          kind: "opening-director-payable",
          amount: { currency: "GBP", minorUnits: "120000" },
          payerId: "founder",
          source: {
            kind: "opening-balance",
            id: "ob-dl",
            label: "Opening DLA",
            date: "2026-03-31",
          },
        },
      ],
      "GBP",
    );
    expect(lines.find((l) => l.account === "cash")?.amount.minorUnits).toBe("450000");
    expect(lines.find((l) => l.account === "director-payable")?.amount.minorUnits).toBe("120000");
    expect(lines.find((l) => l.account === "earnings")?.amount.minorUnits).toBe("330000");
  });

  it("balances opening overdrafts, director receivables and Stripe payout net deposits accurately", () => {
    const lines = balanceSheet(
      [
        {
          kind: "opening-overdraft",
          amount: { currency: "GBP", minorUnits: "50000" },
          walletId: "main-gbp",
          source: {
            kind: "opening-balance",
            id: "ob-od",
            label: "Opening Overdraft",
            date: "2026-03-31",
          },
        },
        {
          kind: "opening-director-receivable",
          amount: { currency: "GBP", minorUnits: "80000" },
          payerId: "founder",
          source: {
            kind: "opening-balance",
            id: "ob-dr",
            label: "Opening Director Receivable",
            date: "2026-03-31",
          },
        },
        {
          kind: "processor-payout-net",
          amount: { currency: "GBP", minorUnits: "90000" },
          walletId: "main-gbp",
          source: {
            kind: "transaction",
            id: "tx-stripe",
            label: "STRIPE PAYOUT",
            date: "2026-04-05",
          },
        },
      ],
      "GBP",
    );
    // Wallet: -500 + 900 = +400 cash; Director receivable: +800; Earnings: -500 + 800 + 900 = +1200
    expect(lines.find((l) => l.account === "cash")?.amount.minorUnits).toBe("40000");
    expect(lines.find((l) => l.account === "overdraft")).toBeUndefined();
    expect(lines.find((l) => l.account === "director-receivable")?.amount.minorUnits).toBe("80000");
    expect(lines.find((l) => l.account === "earnings")?.amount.minorUnits).toBe("120000");
  });

  it("posts indirect tax to tax-payable/tax-receivable while preserving Assets === Liabilities + Equity", () => {
    const assertBalanced = (events: BalanceEvent[]) => {
      const lines = balanceSheet(events, "GBP");
      const byAccount = new Map(lines.map((l) => [l.account, BigInt(l.amount.minorUnits)]));
      const assets =
        (byAccount.get("cash") ?? 0n) +
        (byAccount.get("receivables") ?? 0n) +
        (byAccount.get("director-receivable") ?? 0n) +
        (byAccount.get("tax-receivable") ?? 0n);
      const liabilitiesAndEquity =
        (byAccount.get("director-payable") ?? 0n) +
        (byAccount.get("tax-payable") ?? 0n) +
        (byAccount.get("overdraft") ?? 0n) +
        (byAccount.get("earnings") ?? 0n);
      expect(assets).toBe(liabilitiesAndEquity);
      return totals(events);
    };

    const gbp = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
    const inv: BalanceEvent = { ...event("invoice", "120000", "inv-1"), taxAmount: gbp("20000") };
    expect(assertBalanced([inv])).toEqual({
      receivables: "120000",
      "tax-payable": "20000",
      earnings: "100000",
    });

    const paid = event("invoice-payment", "120000", "pay-1");
    const bankExp: BalanceEvent = {
      ...event("bank-expense", "12000", "exp-1"),
      taxAmount: gbp("2000"),
    };
    const personalExp: BalanceEvent = {
      ...event("personal-expense", "6000", "pers-1", { payerId: "founder" }),
      taxAmount: gbp("1000"),
    };
    const refund: BalanceEvent = {
      ...event("expense-refund", "2400", "ref-1"),
      taxAmount: gbp("400"),
    };
    expect(assertBalanced([inv, paid, bankExp, personalExp, refund])).toEqual({
      cash: "110400",
      receivables: "0",
      "director-payable": "6000",
      "tax-payable": "17400",
      earnings: "87000",
    });

    const settlement = event("tax-control-payment", "17400", "hmrc-pay");
    expect(assertBalanced([inv, paid, bankExp, personalExp, refund, settlement])).toEqual({
      cash: "93000",
      receivables: "0",
      "director-payable": "6000",
      "tax-payable": "0",
      earnings: "87000",
    });
  });

  it("moves net reclaimable indirect tax to tax-receivable and clears it on tax-control-refund", () => {
    const gbp = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
    const advance = event("advance", "20000", "adv-1");
    const inv: BalanceEvent = { ...event("invoice", "6000", "inv-1"), taxAmount: gbp("1000") };
    const exp: BalanceEvent = {
      ...event("bank-expense", "18000", "exp-1"),
      taxAmount: gbp("3000"),
    };
    // Net tax control = +1000 - 3000 = -2000 -> flipped to tax-receivable +2000 with entries [-1000, +3000]
    expect(totals([advance, inv, exp])).toEqual({
      cash: "2000",
      receivables: "6000",
      "tax-receivable": "2000",
      "director-payable": "20000",
      earnings: "-10000",
    });
    expect(
      balanceSheet([advance, inv, exp], "GBP")
        .find((line) => line.account === "tax-receivable")
        ?.entries.map((entry) => [entry.source.id, entry.amount.minorUnits]),
    ).toEqual([
      ["inv-1", "-1000"],
      ["exp-1", "3000"],
    ]);

    const hmrcRefund = event("tax-control-refund", "2000", "hmrc-ref");
    expect(totals([advance, inv, exp, hmrcRefund])).toEqual({
      cash: "4000",
      receivables: "6000",
      "director-payable": "20000",
      "tax-payable": "0",
      earnings: "-10000",
    });

    // Overpayment to tax authority flips tax-payable to tax-receivable while remaining balanced
    const overpay = event("tax-control-payment", "500", "overpay");
    expect(totals([advance, inv, exp, hmrcRefund, overpay])).toEqual({
      cash: "3500",
      receivables: "6000",
      "tax-receivable": "500",
      "director-payable": "20000",
      earnings: "-10000",
    });
  });

  it("handles tax-only bills, 0/3-decimal and large bigint tax amounts, and rejects invalid taxAmount inputs", () => {
    const gbp = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
    expect(
      totals([
        event("advance", "5000", "adv"),
        { ...event("bank-expense", "5000", "import-vat"), taxAmount: gbp("5000") },
      ]),
    ).toEqual({
      cash: "0",
      "tax-receivable": "5000",
      "director-payable": "5000",
    });
    expect(
      totals([{ ...event("invoice", "5000", "tax-only-inv"), taxAmount: gbp("5000") }]),
    ).toEqual({
      receivables: "5000",
      "tax-payable": "5000",
    });

    expect(totals([{ ...event("invoice", "10000", "zero-vat"), taxAmount: gbp("0") }])).toEqual({
      receivables: "10000",
      earnings: "10000",
    });

    // 0-decimal JPY, 3-decimal KWD, and > MAX_SAFE_INTEGER GBP
    const jpyLines = balanceSheet(
      [
        {
          kind: "invoice",
          amount: { currency: "JPY", minorUnits: "1100" },
          taxAmount: { currency: "JPY", minorUnits: "100" },
          source: { kind: "invoice", id: "jpy-1", label: "JPY inv", date: "2026-01-01" },
        },
      ],
      "JPY",
    );
    expect(Object.fromEntries(jpyLines.map((l) => [l.account, l.amount.minorUnits]))).toEqual({
      receivables: "1100",
      "tax-payable": "100",
      earnings: "1000",
    });

    const kwdLines = balanceSheet(
      [
        {
          kind: "invoice",
          amount: { currency: "KWD", minorUnits: "10500" },
          taxAmount: { currency: "KWD", minorUnits: "500" },
          source: { kind: "invoice", id: "kwd-1", label: "KWD inv", date: "2026-01-01" },
        },
      ],
      "KWD",
    );
    expect(Object.fromEntries(kwdLines.map((l) => [l.account, l.amount.minorUnits]))).toEqual({
      receivables: "10500",
      "tax-payable": "500",
      earnings: "10000",
    });

    expect(
      totals([
        {
          ...event("invoice", "1080863910568919160", "huge"),
          taxAmount: gbp("180143985094819860"),
        },
      ]),
    ).toEqual({
      receivables: "1080863910568919160",
      "tax-payable": "180143985094819860",
      earnings: "900719925474099300",
    });

    for (const kind of [
      "advance",
      "invoice-payment",
      "tax-control-payment",
      "tax-payment",
      "owner-capital",
      "owner-drawings",
    ] as const) {
      expect(() =>
        balanceSheet([{ ...event(kind, "1000", "bad"), taxAmount: gbp("0") }], "GBP"),
      ).toThrow(/only supported/);
    }
    expect(() =>
      balanceSheet(
        [
          {
            ...event("invoice", "1000", "bad-curr"),
            taxAmount: { currency: "EUR", minorUnits: "200" },
          },
        ],
        "GBP",
      ),
    ).toThrow(/requested currency/);
    expect(() =>
      balanceSheet([{ ...event("invoice", "1000", "neg"), taxAmount: gbp("-1") }], "GBP"),
    ).toThrow(/between zero and the event amount/);
    expect(() =>
      balanceSheet([{ ...event("invoice", "1000", "too-big"), taxAmount: gbp("1001") }], "GBP"),
    ).toThrow(/between zero and the event amount/);
  });

  it("tracks sole trader owner-capital and owner-drawings separately from earnings across currencies, wallets, VAT and boundaries", () => {
    const assertBalanceEquation = (
      events: BalanceEvent[],
      currency: "GBP" | "JPY" | "KWD" = "GBP",
    ) => {
      const lines = balanceSheet(events, currency);
      for (const line of lines) {
        expect(line.amount.currency).toBe(currency);
        expect(
          line.entries.reduce((total, entry) => total + BigInt(entry.amount.minorUnits), 0n),
        ).toBe(BigInt(line.amount.minorUnits));
      }
      const byAccount = new Map(lines.map((l) => [l.account, BigInt(l.amount.minorUnits)]));
      const assets =
        (byAccount.get("cash") ?? 0n) +
        (byAccount.get("receivables") ?? 0n) +
        (byAccount.get("director-receivable") ?? 0n) +
        (byAccount.get("tax-receivable") ?? 0n);
      const liabilitiesAndEquity =
        (byAccount.get("director-payable") ?? 0n) +
        (byAccount.get("tax-payable") ?? 0n) +
        (byAccount.get("overdraft") ?? 0n) +
        (byAccount.get("owner-capital") ?? 0n) +
        (byAccount.get("owner-drawings") ?? 0n) +
        (byAccount.get("earnings") ?? 0n);
      expect(assets).toBe(liabilitiesAndEquity);
      return Object.fromEntries(lines.map((line) => [line.account, line.amount.minorUnits]));
    };

    // Multiple capital/drawings events + VAT-split invoice & expense + opening cash
    const fullScenario: BalanceEvent[] = [
      {
        kind: "opening-cash",
        amount: { currency: "GBP", minorUnits: "20000" },
        walletId: "main",
        source: { kind: "opening-balance", id: "ob-1", label: "Opening", date: "2026-03-31" },
      },
      event("owner-capital", "60000", "cap-1", { walletId: "main" }),
      event("owner-capital", "40000", "cap-2", { walletId: "main" }),
      {
        ...event("invoice", "60000", "inv-1"),
        taxAmount: { currency: "GBP", minorUnits: "10000" },
      },
      event("invoice-payment", "60000", "pay-1", { walletId: "main" }),
      {
        ...event("bank-expense", "12000", "exp-1", { walletId: "main" }),
        taxAmount: { currency: "GBP", minorUnits: "2000" },
      },
      event("owner-drawings", "20000", "draw-1", { walletId: "main" }),
      event("owner-drawings", "10000", "draw-2", { walletId: "main" }),
    ];
    expect(assertBalanceEquation(fullScenario)).toEqual({
      cash: "138000",
      receivables: "0",
      "tax-payable": "8000",
      "owner-capital": "100000",
      "owner-drawings": "-30000",
      earnings: "60000",
    });

    const fullLines = balanceSheet(fullScenario, "GBP");
    expect(
      fullLines
        .find((l) => l.account === "owner-capital")
        ?.entries.map((e) => [e.source.id, e.amount.minorUnits]),
    ).toEqual([
      ["cap-1", "60000"],
      ["cap-2", "40000"],
    ]);
    expect(
      fullLines
        .find((l) => l.account === "owner-drawings")
        ?.entries.map((e) => [e.source.id, e.amount.minorUnits]),
    ).toEqual([
      ["draw-1", "-20000"],
      ["draw-2", "-10000"],
    ]);

    // Multi-wallet isolation: capital into wallet A, drawings exceeding wallet B -> separate cash & overdraft
    expect(
      assertBalanceEquation([
        event("owner-capital", "50000", "cap-a", { walletId: "wallet-a" }),
        event("owner-drawings", "25000", "draw-b", { walletId: "wallet-b" }),
      ]),
    ).toEqual({
      cash: "50000",
      "owner-capital": "50000",
      "owner-drawings": "-25000",
      overdraft: "25000",
    });

    // Equal capital + drawings in one wallet retains zero-balance cash with both entries
    const zeroCashEvents = [
      event("owner-capital", "15000", "cap-z", { walletId: "main" }),
      event("owner-drawings", "15000", "draw-z", { walletId: "main" }),
    ];
    expect(assertBalanceEquation(zeroCashEvents)).toEqual({
      cash: "0",
      "owner-capital": "15000",
      "owner-drawings": "-15000",
    });
    expect(
      balanceSheet(zeroCashEvents, "GBP").find((l) => l.account === "cash")?.entries,
    ).toHaveLength(2);

    // Drawings exceeding prior capital flip wallet entries into overdraft while remaining balanced
    const overdrawnEvents = [
      event("owner-capital", "10000", "cap-small", { walletId: "main" }),
      event("owner-drawings", "25000", "draw-big", { walletId: "main" }),
    ];
    expect(assertBalanceEquation(overdrawnEvents)).toEqual({
      "owner-capital": "10000",
      "owner-drawings": "-25000",
      overdraft: "15000",
    });
    expect(
      balanceSheet(overdrawnEvents, "GBP")
        .find((l) => l.account === "overdraft")
        ?.entries.map((e) => [e.source.id, e.amount.minorUnits]),
    ).toEqual([
      ["cap-small", "-10000"],
      ["draw-big", "25000"],
    ]);

    // 0-decimal JPY, 3-decimal KWD, and > MAX_SAFE_INTEGER bigint values
    expect(
      assertBalanceEquation(
        [
          {
            kind: "owner-capital",
            amount: { currency: "JPY", minorUnits: "100000" },
            source: { kind: "transaction", id: "jpy-cap", label: "JPY cap", date: "2026-01-01" },
          },
          {
            kind: "owner-drawings",
            amount: { currency: "JPY", minorUnits: "35000" },
            source: { kind: "transaction", id: "jpy-draw", label: "JPY draw", date: "2026-01-02" },
          },
        ],
        "JPY",
      ),
    ).toEqual({ cash: "65000", "owner-capital": "100000", "owner-drawings": "-35000" });

    expect(
      assertBalanceEquation(
        [
          {
            kind: "owner-capital",
            amount: { currency: "KWD", minorUnits: "50000" },
            source: { kind: "transaction", id: "kwd-cap", label: "KWD cap", date: "2026-01-01" },
          },
          {
            kind: "owner-drawings",
            amount: { currency: "KWD", minorUnits: "12500" },
            source: { kind: "transaction", id: "kwd-draw", label: "KWD draw", date: "2026-01-02" },
          },
        ],
        "KWD",
      ),
    ).toEqual({ cash: "37500", "owner-capital": "50000", "owner-drawings": "-12500" });

    expect(
      assertBalanceEquation([
        event("owner-capital", "900719925474099300", "big-cap"),
        event("owner-drawings", "1", "big-draw"),
      ]),
    ).toEqual({
      cash: "900719925474099299",
      "owner-capital": "900719925474099300",
      "owner-drawings": "-1",
    });

    // Rejects non-positive and mismatched-currency owner equity events
    for (const kind of ["owner-capital", "owner-drawings"] as const) {
      expect(() => balanceSheet([event(kind, "0", "zero")], "GBP")).toThrow(/positive/);
      expect(() => balanceSheet([event(kind, "-100", "neg")], "GBP")).toThrow(/positive/);
      expect(() =>
        balanceSheet(
          [{ ...event(kind, "100", "eur"), amount: { currency: "EUR", minorUnits: "100" } }],
          "GBP",
        ),
      ).toThrow(/requested currency/);
    }
  });

  it("reverses unpaid and paid invoices via credit-note with VAT split while preserving Assets === Liabilities + Equity", () => {
    const assertEquation = (events: BalanceEvent[], currency: "GBP" | "JPY" | "KWD" = "GBP") => {
      const lines = balanceSheet(events, currency);
      for (const line of lines) {
        expect(line.amount.currency).toBe(currency);
        expect(
          line.entries.reduce((total, entry) => total + BigInt(entry.amount.minorUnits), 0n),
        ).toBe(BigInt(line.amount.minorUnits));
      }
      const byAccount = new Map(lines.map((l) => [l.account, BigInt(l.amount.minorUnits)]));
      const assets =
        (byAccount.get("cash") ?? 0n) +
        (byAccount.get("receivables") ?? 0n) +
        (byAccount.get("director-receivable") ?? 0n) +
        (byAccount.get("tax-receivable") ?? 0n);
      const liabilitiesAndEquity =
        (byAccount.get("director-payable") ?? 0n) +
        (byAccount.get("tax-payable") ?? 0n) +
        (byAccount.get("customer-credits") ?? 0n) +
        (byAccount.get("overdraft") ?? 0n) +
        (byAccount.get("owner-capital") ?? 0n) +
        (byAccount.get("owner-drawings") ?? 0n) +
        (byAccount.get("earnings") ?? 0n);
      expect(assets).toBe(liabilitiesAndEquity);
      return Object.fromEntries(lines.map((line) => [line.account, line.amount.minorUnits]));
    };

    const gbp = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });

    // 1) Unpaid VAT invoice + full VAT credit note clears receivables, tax-payable, and earnings to zero
    const inv: BalanceEvent = { ...event("invoice", "120000", "inv-1"), taxAmount: gbp("20000") };
    const cn: BalanceEvent = { ...event("credit-note", "120000", "cn-1"), taxAmount: gbp("20000") };
    expect(assertEquation([inv, cn])).toEqual({
      receivables: "0",
      "tax-payable": "0",
      earnings: "0",
    });

    // 2) Paid VAT invoice + full VAT credit note moves negative receivable to customer-credits liability
    const pay = event("invoice-payment", "120000", "pay-1");
    expect(assertEquation([inv, pay, cn])).toEqual({
      cash: "120000",
      "customer-credits": "120000",
      "tax-payable": "0",
      earnings: "0",
    });
    expect(
      balanceSheet([inv, pay, cn], "GBP")
        .find((l) => l.account === "customer-credits")
        ?.entries.map((e) => [e.source.id, e.amount.minorUnits]),
    ).toEqual([
      ["inv-1", "-120000"],
      ["pay-1", "120000"],
      ["cn-1", "120000"],
    ]);

    // 3) Standalone credit note in a later period flips tax control to tax-receivable and receivables to customer-credits
    const standaloneLines = balanceSheet([cn], "GBP");
    expect(assertEquation([cn])).toEqual({
      "tax-receivable": "20000",
      "customer-credits": "120000",
      earnings: "-100000",
    });
    expect(
      standaloneLines
        .find((l) => l.account === "earnings")
        ?.entries.map((e) => [e.source.id, e.amount.minorUnits]),
    ).toEqual([["cn-1", "-100000"]]);

    // 4) Credit note pushing a positive taxControl into tax-receivable flips entry signs cleanly
    const smallInv: BalanceEvent = {
      ...event("invoice", "60000", "inv-small"),
      taxAmount: gbp("10000"),
      customerId: "cust-a",
    };
    const bigCn: BalanceEvent = {
      ...event("credit-note", "120000", "cn-big"),
      taxAmount: gbp("20000"),
      customerId: "cust-a",
    };
    const flippedLines = balanceSheet([smallInv, bigCn], "GBP");
    expect(assertEquation([smallInv, bigCn])).toEqual({
      "tax-receivable": "10000",
      "customer-credits": "60000",
      earnings: "-50000",
    });
    expect(
      flippedLines
        .find((l) => l.account === "tax-receivable")
        ?.entries.map((e) => [e.source.id, e.amount.minorUnits]),
    ).toEqual([
      ["inv-small", "-10000"],
      ["cn-big", "20000"],
    ]);

    // 5) Distinct customerIds keep receivables and customer-credits separate (no cross-customer netting)
    const custAInv: BalanceEvent = {
      ...event("invoice", "50000", "inv-a"),
      customerId: "cust-a",
    };
    const custBInv: BalanceEvent = {
      ...event("invoice", "12000", "inv-b"),
      customerId: "cust-b",
    };
    const custBPay: BalanceEvent = {
      ...event("invoice-payment", "12000", "pay-b"),
      customerId: "cust-b",
    };
    const custBCn: BalanceEvent = {
      ...event("credit-note", "12000", "cn-b"),
      customerId: "cust-b",
    };
    expect(assertEquation([custAInv, custBInv, custBPay, custBCn])).toEqual({
      cash: "12000",
      receivables: "50000",
      "customer-credits": "12000",
      earnings: "50000",
    });

    // 6) Same customer nets credit note against their own unpaid receivable
    const custACn: BalanceEvent = {
      ...event("credit-note", "20000", "cn-a"),
      customerId: "cust-a",
    };
    expect(assertEquation([custAInv, custACn])).toEqual({
      receivables: "30000",
      earnings: "30000",
    });

    // 7) Partial credit note on a paid invoice retains uncredited earnings and VAT
    const partialCn: BalanceEvent = {
      ...event("credit-note", "36000", "cn-partial"),
      taxAmount: gbp("6000"),
      customerId: "cust-p",
    };
    expect(
      assertEquation([
        { ...inv, customerId: "cust-p" },
        { ...pay, customerId: "cust-p" },
        partialCn,
      ]),
    ).toEqual({
      cash: "120000",
      "customer-credits": "36000",
      "tax-payable": "14000",
      earnings: "70000",
    });

    // 8) customer-refund settles customer-credits partially, in full, and into wallet overdraft
    const partialRefund: BalanceEvent = {
      ...event("customer-refund", "5000", "ref-1"),
      customerId: "cust-b",
      walletId: "main",
    };
    const restRefund: BalanceEvent = {
      ...event("customer-refund", "7000", "ref-2"),
      customerId: "cust-b",
      walletId: "main",
    };
    expect(
      assertEquation([custBInv, { ...custBPay, walletId: "main" }, custBCn, partialRefund]),
    ).toEqual({
      cash: "7000",
      "customer-credits": "7000",
      earnings: "0",
    });
    expect(
      assertEquation([
        custBInv,
        { ...custBPay, walletId: "main" },
        custBCn,
        partialRefund,
        restRefund,
      ]),
    ).toEqual({
      cash: "0",
      receivables: "0",
      earnings: "0",
    });
    expect(
      assertEquation([
        { ...custBCn, customerId: "cust-b" },
        { ...event("customer-refund", "12000", "ref-od"), customerId: "cust-b", walletId: "main" },
      ]),
    ).toEqual({
      receivables: "0",
      overdraft: "12000",
      earnings: "-12000",
    });

    // 9) taxAmount boundary cases on credit-note: omitted, zero, and tax-only (taxAmount === amount)
    expect(assertEquation([event("credit-note", "10000", "cn-notax")])).toEqual({
      "customer-credits": "10000",
      earnings: "-10000",
    });
    expect(
      assertEquation([{ ...event("credit-note", "10000", "cn-zero-tax"), taxAmount: gbp("0") }]),
    ).toEqual({
      "customer-credits": "10000",
      earnings: "-10000",
    });
    expect(
      assertEquation([{ ...event("credit-note", "2000", "cn-tax-only"), taxAmount: gbp("2000") }]),
    ).toEqual({
      "tax-receivable": "2000",
      "customer-credits": "2000",
    });

    // 10) 0-decimal JPY, 3-decimal KWD, and > MAX_SAFE_INTEGER
    expect(
      assertEquation(
        [
          {
            kind: "invoice",
            amount: { currency: "JPY", minorUnits: "1100" },
            taxAmount: { currency: "JPY", minorUnits: "100" },
            source: { kind: "invoice", id: "jpy-inv", label: "INV", date: "2026-01-01" },
          },
          {
            kind: "credit-note",
            amount: { currency: "JPY", minorUnits: "550" },
            taxAmount: { currency: "JPY", minorUnits: "50" },
            source: { kind: "invoice", id: "jpy-cn", label: "CN", date: "2026-01-02" },
          },
        ],
        "JPY",
      ),
    ).toEqual({ receivables: "550", "tax-payable": "50", earnings: "500" });

    expect(
      assertEquation(
        [
          {
            kind: "credit-note",
            amount: { currency: "KWD", minorUnits: "10500" },
            taxAmount: { currency: "KWD", minorUnits: "500" },
            source: { kind: "invoice", id: "kwd-cn", label: "CN", date: "2026-01-02" },
          },
        ],
        "KWD",
      ),
    ).toEqual({ "tax-receivable": "500", "customer-credits": "10500", earnings: "-10000" });

    expect(
      assertEquation([
        {
          ...event("credit-note", "1080863910568919160", "big-cn"),
          taxAmount: gbp("180143985094819860"),
        },
      ]),
    ).toEqual({
      "tax-receivable": "180143985094819860",
      "customer-credits": "1080863910568919160",
      earnings: "-900719925474099300",
    });

    // 11) Input validation & non-mutation on credit-note and customer-refund
    const frozenCn = Object.freeze({
      kind: "credit-note" as const,
      amount: Object.freeze({ currency: "GBP" as const, minorUnits: "1200" }),
      taxAmount: Object.freeze({ currency: "GBP" as const, minorUnits: "200" }),
      customerId: "cust-z",
      source: Object.freeze({
        kind: "invoice" as const,
        id: "cn-frozen",
        label: "CN-F",
        date: "2026-04-10",
      }),
    });
    const frozenResult = balanceSheet([frozenCn], "GBP");
    expect(frozenResult.find((l) => l.account === "customer-credits")?.entries[0]?.source).not.toBe(
      frozenCn.source,
    );

    expect(() =>
      balanceSheet([{ ...event("credit-note", "1000", "bad"), taxAmount: gbp("1001") }], "GBP"),
    ).toThrow(/between zero and the event amount/);
    expect(() =>
      balanceSheet([{ ...event("credit-note", "1000", "bad"), taxAmount: gbp("-1") }], "GBP"),
    ).toThrow(/between zero and the event amount/);
    expect(() =>
      balanceSheet(
        [
          {
            ...event("credit-note", "1000", "bad"),
            taxAmount: { currency: "EUR", minorUnits: "100" },
          },
        ],
        "GBP",
      ),
    ).toThrow(/requested currency/);
    expect(() =>
      balanceSheet(
        [
          {
            kind: "credit-note",
            amount: { currency: "EUR", minorUnits: "1000" },
            source: { kind: "invoice", id: "bad", label: "CN", date: "2026-04-10" },
          },
        ],
        "GBP",
      ),
    ).toThrow(/requested currency/);
    expect(() => balanceSheet([event("credit-note", "0", "bad")], "GBP")).toThrow(/positive/);
    expect(() => balanceSheet([event("credit-note", "-100", "bad")], "GBP")).toThrow(/positive/);
    expect(() =>
      balanceSheet([{ ...event("customer-refund", "1000", "bad"), taxAmount: gbp("100") }], "GBP"),
    ).toThrow(/only supported on invoice, credit-note, expense and refund events/);
  });
});
