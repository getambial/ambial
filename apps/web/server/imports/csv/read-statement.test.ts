import { describe, expect, it } from "vitest";
import { inspectBankCsv, readGenericBankCsv } from "./read-statement";

const starlingCsv = [
  "Date,Counter Party,Reference,Type,Amount (GBP),Balance (GBP)",
  "14/04/2026,Acme Client Ltd,INV-001,FASTER PAYMENT,1250.00,2250.00",
  "15/04/2026,Linear Software,,CARD,-48.50,2201.50",
  "15/04/2026,Pret Coffee,,CARD,-3.50,2198.00",
  "15/04/2026,Pret Coffee,,CARD,-3.50,2194.50",
].join("\n");

const splitColumnsCsv = [
  "Transaction Date,Details,Money Out,Money In",
  '2026-04-01,HMRC Corporation Tax,"£1,200.50",',
  "2026-04-02,Stripe Payout,,£850.25",
].join("\n");

describe("inspectBankCsv", () => {
  it("auto-suggests columns for a Starling Business CSV and flags it as non-Revolut", () => {
    const info = inspectBankCsv(starlingCsv);
    expect(info.isRevolut).toBe(false);
    expect(info.headers).toEqual([
      "Date",
      "Counter Party",
      "Reference",
      "Type",
      "Amount (GBP)",
      "Balance (GBP)",
    ]);
    expect(info.sampleRows).toHaveLength(4);
    expect(info.suggested).toMatchObject({
      currency: "GBP",
      dateColumn: "Date",
      descriptionColumn: "Counter Party",
      referenceColumn: "Reference",
      amountMode: "signed",
      amountColumn: "Amount (GBP)",
      balanceColumn: "Balance (GBP)",
    });
  });

  it("auto-detects split debit/credit columns for high-street bank CSVs", () => {
    const info = inspectBankCsv(splitColumnsCsv);
    expect(info.isRevolut).toBe(false);
    expect(info.suggested).toMatchObject({
      amountMode: "split",
      dateColumn: "Transaction Date",
      descriptionColumn: "Details",
      debitColumn: "Money Out",
      creditColumn: "Money In",
    });
  });

  it("detects Revolut Business CSVs automatically", () => {
    const revolut =
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate\n";
    expect(inspectBankCsv(revolut).isRevolut).toBe(true);
  });
});

describe("readGenericBankCsv", () => {
  it("parses oldest-first UK dates, reconciles balances, normalises to newest-first and keeps identical same-day rows distinct", () => {
    const rows = readGenericBankCsv(starlingCsv, {
      accountName: "Starling GBP",
      currency: "GBP",
      dateColumn: "Date",
      dateFormat: "auto",
      descriptionColumn: "Counter Party",
      referenceColumn: "Reference",
      amountMode: "signed",
      amountColumn: "Amount (GBP)",
      balanceColumn: "Balance (GBP)",
    });

    expect(rows).toHaveLength(4);
    // Normalised to newest-first with sequential row numbers starting at 2
    expect(rows[0]).toMatchObject({
      rowNumber: 2,
      account: "Starling GBP",
      completedDate: "2026-04-15",
      description: "Pret Coffee",
      type: "DEBIT",
      amount: { currency: "GBP", minorUnits: -350n },
      balance: { currency: "GBP", minorUnits: 219450n },
    });
    expect(rows[3]).toMatchObject({
      rowNumber: 5,
      completedDate: "2026-04-14",
      description: "Acme Client Ltd",
      reference: "INV-001",
      type: "CREDIT",
      amount: { currency: "GBP", minorUnits: 125000n },
      balance: { currency: "GBP", minorUnits: 225000n },
    });
    // Both Pret Coffee rows on 15/04/2026 have distinct deterministic IDs
    expect(rows[0]?.transactionId).not.toBe(rows[1]?.transactionId);
    expect(rows.every((row) => !row.balanceMissing)).toBe(true);
  });

  it("parses split debit/credit columns with currency symbols, commas and no running balance", () => {
    const rows = readGenericBankCsv(splitColumnsCsv, {
      accountName: "High Street GBP",
      currency: "GBP",
      dateColumn: "Transaction Date",
      dateFormat: "iso",
      descriptionColumn: "Details",
      amountMode: "split",
      debitColumn: "Money Out",
      creditColumn: "Money In",
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      completedDate: "2026-04-02",
      description: "Stripe Payout",
      type: "CREDIT",
      amount: { currency: "GBP", minorUnits: 85025n },
      balanceMissing: true,
    });
    expect(rows[1]).toMatchObject({
      completedDate: "2026-04-01",
      description: "HMRC Corporation Tax",
      type: "DEBIT",
      amount: { currency: "GBP", minorUnits: -120050n },
      balanceMissing: true,
    });
  });

  it("rejects inconsistent running balances and conflicting debit/credit rows", () => {
    const brokenBalance = [
      "Date,Description,Amount,Balance",
      "14/04/2026,Opening,100.00,100.00",
      "15/04/2026,Expense,-20.00,999.00",
    ].join("\n");
    expect(() =>
      readGenericBankCsv(brokenBalance, {
        accountName: "Test",
        currency: "GBP",
        dateColumn: "Date",
        dateFormat: "uk",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
        balanceColumn: "Balance",
      }),
    ).toThrow(/Running balance column does not reconcile/);

    const conflictingSplit = ["Date,Description,Out,In", "2026-04-01,Weird,10.00,20.00"].join("\n");
    expect(() =>
      readGenericBankCsv(conflictingSplit, {
        accountName: "Test",
        currency: "GBP",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "split",
        debitColumn: "Out",
        creditColumn: "In",
      }),
    ).toThrow(/both money out and money in/i);
  });

  it("does not silently reinterpret unsupported or mismatched CSV currencies as GBP", () => {
    const jpyCsv = ["Date,Description,Currency,Amount", "2026-04-01,Tokyo Hotel,JPY,-1000"].join(
      "\n",
    );
    expect(inspectBankCsv(jpyCsv).suggested.currency).toBeUndefined();
    expect(() =>
      readGenericBankCsv(jpyCsv, {
        accountName: "JPY Wallet",
        currency: "GBP",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Currency/);

    const jpyHeaderCsv = ["Date,Description,Amount (JPY)", "2026-04-01,Tokyo Hotel,-1000"].join(
      "\n",
    );
    expect(inspectBankCsv(jpyHeaderCsv).suggested.currency).toBeUndefined();
    expect(() =>
      readGenericBankCsv(jpyHeaderCsv, {
        accountName: "JPY Wallet",
        currency: "GBP",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (JPY)",
      }),
    ).toThrow(/GBP, EUR or USD/);

    // Non-kernel & special ISO 4217 currencies (e.g. PKR, RUB, CLF, XAU) must never default to or import as GBP
    for (const code of ["PKR", "RUB", "CLF", "XAU"]) {
      const nonKernelCsv = [
        `Date,Description,Amount (${code})`,
        "2026-04-01,Overseas Expense,-1000.00",
      ].join("\n");
      expect(inspectBankCsv(nonKernelCsv).suggested.currency).toBeUndefined();
      expect(() =>
        readGenericBankCsv(nonKernelCsv, {
          accountName: `${code} Wallet`,
          currency: "GBP",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: `Amount (${code})`,
        }),
      ).toThrow(/GBP, EUR or USD/);
    }

    // Standalone ISO tokens (both uppercase and lowercase, inside or outside parentheses) are detected and enforced
    for (const [header, expectedSuggested] of [
      ["Amount in USD (net)", "USD"],
      ["Amount in usd (net)", "USD"],
      ["Amount eur", "EUR"],
      ["Amount in jpy", undefined],
      ["Amount (USD net)", "USD"],
      ["Amount ( USD )", "USD"],
      ["Amount (in JPY)", undefined],
    ] as const) {
      const csv = [`Date,Description,${header}`, "2026-04-01,Foreign Vendor,-100.00"].join("\n");
      expect(inspectBankCsv(csv).suggested.currency).toBe(expectedSuggested);
      expect(() =>
        readGenericBankCsv(csv, {
          accountName: "Foreign Wallet",
          currency: "GBP",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: header,
        }),
      ).toThrow(/GBP, EUR or USD/);
    }

    // Duplicate Currency columns containing conflicting currencies (GBP and JPY) must be rejected
    const dupCurrencyCsv = [
      "Date,Description,Currency,Currency,Amount",
      "2026-04-01,Mixed Row,GBP,JPY,-100.00",
    ].join("\n");
    expect(inspectBankCsv(dupCurrencyCsv).suggested.currency).toBeUndefined();
    expect(() =>
      readGenericBankCsv(dupCurrencyCsv, {
        accountName: "Mixed Wallet",
        currency: "GBP",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Currency/);
  });
});
