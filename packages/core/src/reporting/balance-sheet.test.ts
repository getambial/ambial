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
          kind: "stripe-payout-net",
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
});
