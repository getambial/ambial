import { describe, expect, it, vi } from "vitest";

import { readRevolutStatement } from "./read-statement";

vi.mock("server-only", () => ({}));

const headers = [
  "Date completed (UTC)",
  "ID",
  "Type",
  "State",
  "Description",
  "Reference",
  "Account",
  "Payment currency",
  "Total amount",
  "Amount",
  "Orig currency",
  "Orig amount",
  "Fee",
  "Fee currency",
  "Balance",
  "Exchange rate",
];

const payment: Record<string, string> = {
  "Date completed (UTC)": "2026-11-03",
  ID: "synthetic-payment",
  Type: "CARD_PAYMENT",
  State: "COMPLETED",
  Description: "Example hosting",
  Reference: "",
  Account: "Example GBP wallet",
  "Payment currency": "GBP",
  "Total amount": "-10.50",
  Amount: "-10.00",
  "Orig currency": "USD",
  "Orig amount": "-12.00",
  Fee: "-0.50",
  "Fee currency": "GBP",
  Balance: "89.50",
  "Exchange rate": "1.2000000000",
};

function csv(rows: Record<string, string>[], columns = headers): string {
  function quoted(value: string) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return [columns, ...rows.map((row) => columns.map((column) => row[column] ?? ""))]
    .map((row) => row.map(quoted).join(","))
    .join("\r\n");
}

function changed(patch: Record<string, string>) {
  return { ...payment, ...patch };
}

describe("Revolut Business statement reader", () => {
  it("keeps the signed wallet movement, original purchase and fee as separate exact amounts", () => {
    expect(readRevolutStatement(csv([payment]))).toEqual([
      {
        rowNumber: 2,
        account: "Example GBP wallet",
        transactionId: "synthetic-payment",
        type: "CARD_PAYMENT",
        completedDate: "2026-11-03",
        description: "Example hosting",
        reference: "",
        amount: { currency: "GBP", minorUnits: -1050n },
        paymentAmount: { currency: "GBP", minorUnits: -1000n },
        originalAmount: { currency: "USD", minorUnits: -1200n },
        fee: { currency: "GBP", minorUnits: -50n },
        balance: { currency: "GBP", minorUnits: 8950n },
        exchangeRate: "1.2000000000",
      },
    ]);
  });

  it("preserves both exchange legs sharing an ID and a fee reported in one currency", () => {
    const exchange = { ID: "synthetic-exchange", Type: "EXCHANGE", Fee: "-1.00" };
    const rows = readRevolutStatement(
      csv([
        changed({
          ...exchange,
          Amount: "118.00",
          "Total amount": "118.00",
          "Payment currency": "EUR",
          Account: "Example EUR wallet",
        }),
        changed({ ...exchange, Amount: "-100.00", "Total amount": "-101.00" }),
      ]),
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.transactionId)).toEqual([
      "synthetic-exchange",
      "synthetic-exchange",
    ]);
    expect(rows.map((row) => row.amount)).toEqual([
      { currency: "EUR", minorUnits: 11800n },
      { currency: "GBP", minorUnits: -10100n },
    ]);
    expect(rows.map((row) => row.fee)).toEqual([
      { currency: "GBP", minorUnits: -100n },
      { currency: "GBP", minorUnits: -100n },
    ]);
  });

  it("reads top-ups and standalone fee debits without deriving a fee from the Fee field", () => {
    const rows = readRevolutStatement(
      csv([
        changed({
          Type: "TOPUP",
          Amount: "150.00",
          "Total amount": "150.00",
          Fee: "0",
          "Exchange rate": "",
          Balance: "239.50",
        }),
        changed({
          ID: "synthetic-fee",
          Type: "FEE",
          Amount: "-5.00",
          "Total amount": "-5.00",
          Fee: "0",
          "Exchange rate": "",
        }),
      ]),
    );
    expect(rows.map((row) => row.amount.minorUnits)).toEqual([15000n, -500n]);
    expect(rows.map((row) => row.fee.minorUnits)).toEqual([0n, 0n]);
    expect(rows.map((row) => row.exchangeRate)).toEqual([null, null]);
  });

  it("reads BOM, reordered columns, extra columns, escaped quotes and embedded newlines", () => {
    const description = 'Example, "studio"\nsecond line';
    const row = changed({
      Description: description,
      Reference: 'Ref "A", B',
      "Extra field": "ignored",
    });
    const rows = readRevolutStatement(
      `\uFEFF${csv([row, payment], ["Extra field", ...headers.toReversed()])}\r\n`,
    );
    expect(rows[0]?.description).toBe(description);
    expect(rows[0]?.reference).toBe('Ref "A", B');
    expect(rows.map((item) => item.rowNumber)).toEqual([2, 3]);
    expect(rows[1]?.transactionId).toBe("synthetic-payment");
  });

  it("uses integer minor units without losing precision for large amounts", () => {
    const rows = readRevolutStatement(csv([changed({ "Total amount": "9007199254740993.01" })]));
    expect(rows[0]?.amount.minorUnits).toBe(900719925474099301n);
  });

  it("reconciles consecutive wallet balances in reverse source order using the full movement", () => {
    const rows = readRevolutStatement(
      csv([
        changed({ ID: "newest", Balance: "79.00" }),
        payment,
        changed({ ID: "oldest", Balance: "100.00" }),
      ]),
    );
    expect(rows.map((row) => row.balance.minorUnits)).toEqual([7900n, 8950n, 10000n]);
  });

  it("reconciles interleaved wallets by both account and payment currency", () => {
    expect(
      readRevolutStatement(
        csv([
          changed({ ID: "gbp-new", Balance: "79.00" }),
          changed({ ID: "eur-new", "Payment currency": "EUR", Balance: "189.50" }),
          changed({ ID: "other-new", Account: "Other wallet", Balance: "289.50" }),
          payment,
          changed({ ID: "eur-old", "Payment currency": "EUR", Balance: "200.00" }),
          changed({ ID: "other-old", Account: "Other wallet", Balance: "300.00" }),
        ]),
      ),
    ).toHaveLength(6);
  });

  it("does not count a repeated transaction as another wallet movement", () => {
    expect(
      readRevolutStatement(csv([changed({ ID: "newest", Balance: "79.00" }), payment, payment])),
    ).toHaveLength(3);
  });

  it("checks every wallet when provider transaction IDs are shared", () => {
    expect(() =>
      readRevolutStatement(
        csv([
          changed({ ID: "newest", Balance: "79.00" }),
          changed({
            ID: "newest",
            Account: "Other wallet",
            Balance: "189.51",
          }),
          payment,
          changed({ Account: "Other wallet", Balance: "200.00" }),
        ]),
      ),
    ).toThrow("Row 3: Balance does not reconcile with row 5");
  });

  it("rejects a balance discrepancy on the newer source row without sorting same-day rows", () => {
    expect(() =>
      readRevolutStatement(csv([changed({ ID: "newest", Balance: "79.01" }), payment])),
    ).toThrow(
      "Row 2: Balance does not reconcile with row 3 and Total amount for Example GBP wallet (GBP). Check the statement before importing.",
    );
  });

  it("reconciles credits exactly beyond JavaScript number precision and rejects one-cent gaps", () => {
    const older = changed({ ID: "older", Balance: "9007199254740993.01" });
    const newer = changed({
      ID: "newer",
      Type: "TOPUP",
      "Total amount": "0.01",
      Balance: "9007199254740993.02",
    });
    expect(readRevolutStatement(csv([newer, older]))).toHaveLength(2);
    expect(() =>
      readRevolutStatement(csv([{ ...newer, Balance: "9007199254740993.03" }, older])),
    ).toThrow("Row 2: Balance does not reconcile");
  });

  it("rejects missing and duplicate required headers", () => {
    expect(() =>
      readRevolutStatement(
        csv(
          [payment],
          headers.filter((header) => header !== "Total amount"),
        ),
      ),
    ).toThrow();
    expect(() => readRevolutStatement(csv([payment], [...headers, "Total amount"]))).toThrow();
  });

  it.each<Record<string, string>>([
    { State: "PENDING" },
    { Type: "UNSUPPORTED" },
    { "Date completed (UTC)": "2026-02-29" },
    { "Date completed (UTC)": "03/11/2026" },
    { ID: "" },
    { Account: "" },
    { "Payment currency": "UGX" },
    { "Orig currency": "UGX" },
    { "Fee currency": "UGX" },
    { "Total amount": "1.001" },
    { "Total amount": "1e3" },
    { "Total amount": "1,000.00" },
    { Amount: "invalid" },
    { "Orig amount": "" },
    { Fee: "invalid" },
    { Balance: "invalid" },
  ])("rejects unsupported or invalid statement values %j", (patch) => {
    expect(() => readRevolutStatement(csv([changed(patch)]))).toThrow();
  });

  it("accepts completed card refunds and reconciles their positive wallet movement", () => {
    const original = changed({ ID: "orig", Balance: "89.50" });
    const refund = changed({
      ID: "ref-1",
      Type: "CARD_REFUND",
      Description: "Refunded hosting",
      "Total amount": "10.50",
      Amount: "10.50",
      "Orig currency": "GBP",
      "Orig amount": "10.50",
      Fee: "0.00",
      "Exchange rate": "",
      Balance: "100.00",
    });
    const rows = readRevolutStatement(csv([refund, original]));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      type: "CARD_REFUND",
      amount: { currency: "GBP", minorUnits: 1050n },
      balance: { currency: "GBP", minorUnits: 10000n },
    });
  });

  it.each([
    () => `${csv([payment])},"extra"`,
    () => `${csv([payment])}\r\n"unterminated`,
    () => `${headers.join(",")}\r\n"invalid"suffix`,
  ])("rejects malformed CSV without returning partial rows", (input) => {
    expect(() => readRevolutStatement(input())).toThrow();
  });
});
