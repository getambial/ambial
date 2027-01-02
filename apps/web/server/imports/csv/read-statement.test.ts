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

  it("supports all 49 kernel currencies while rejecting mismatched or unsupported CSV currencies", () => {
    const jpyCsv = ["Date,Description,Currency,Amount", "2026-04-01,Tokyo Hotel,JPY,-1000"].join(
      "\n",
    );
    expect(inspectBankCsv(jpyCsv).suggested.currency).toBe("JPY");
    // Importing JPY rows while mapping GBP still fails closed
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
    // Importing JPY rows with currency: "JPY" succeeds with 0-decimal minor units
    expect(
      readGenericBankCsv(jpyCsv, {
        accountName: "JPY Wallet",
        currency: "JPY",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      })[0]?.amount,
    ).toEqual({ currency: "JPY", minorUnits: -1000n });

    // Fractional amounts in 0-decimal JPY fail closed
    const fractionalJpy = ["Date,Description,Amount", "2026-04-01,Tokyo Hotel,-1000.50"].join("\n");
    expect(() =>
      readGenericBankCsv(fractionalJpy, {
        accountName: "JPY Wallet",
        currency: "JPY",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Amount/);

    const jpyHeaderCsv = ["Date,Description,Amount (JPY)", "2026-04-01,Tokyo Hotel,-1000"].join(
      "\n",
    );
    expect(inspectBankCsv(jpyHeaderCsv).suggested.currency).toBe("JPY");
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
    ).toThrow(/supported currency/);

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
      ).toThrow(/supported currency/);
    }

    // Standalone ISO tokens (both uppercase and lowercase, inside or outside parentheses) are detected and enforced
    for (const [header, expectedSuggested] of [
      ["Amount in USD (net)", "USD"],
      ["Amount in usd (net)", "USD"],
      ["Amount eur", "EUR"],
      ["Amount in jpy", "JPY"],
      ["Amount (USD net)", "USD"],
      ["Amount ( USD )", "USD"],
      ["Amount (in JPY)", "JPY"],
    ] as const) {
      const csv = [`Date,Description,${header}`, "2026-04-01,Foreign Vendor,-100"].join("\n");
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
      ).toThrow(/supported currency/);
    }

    // Duplicate Currency columns containing conflicting currencies (GBP and JPY) must be rejected
    const dupCurrencyCsv = [
      "Date,Description,Currency,Currency,Amount",
      "2026-04-01,Mixed Row,GBP,JPY,-100",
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

  it("auto-detects and parses semicolon-delimited German CSVs with DD.MM.YYYY dates, European comma decimals, and trailing minus", () => {
    const germanCsv = [
      "Buchungstag;Verwendungszweck;Referenz;Betrag;Saldo",
      "02.04.2026;Kunde GmbH Rechnung 1;RE-001;1.250,50;2.250,50",
      "03.04.2026;Hetzner Online;INV-99;48,50-;2.202,00",
      "04.04.2026;Büromaterial;;-2,00;2.200,00",
    ].join("\n");

    const info = inspectBankCsv(germanCsv);
    expect(info.detectedDelimiter).toBe(";");
    expect(info.suggested).toMatchObject({
      dateColumn: "Buchungstag",
      dateFormat: "eu-dot",
      descriptionColumn: "Verwendungszweck",
      referenceColumn: "Referenz",
      amountMode: "signed",
      amountColumn: "Betrag",
      balanceColumn: "Saldo",
      numberFormat: "auto",
    });

    const rows = readGenericBankCsv(germanCsv, {
      accountName: "Sparkasse EUR",
      currency: "EUR",
      delimiter: "auto",
      numberFormat: "auto",
      dateColumn: "Buchungstag",
      dateFormat: "eu-dot",
      descriptionColumn: "Verwendungszweck",
      referenceColumn: "Referenz",
      amountMode: "signed",
      amountColumn: "Betrag",
      balanceColumn: "Saldo",
    });

    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      completedDate: "2026-04-04",
      description: "Büromaterial",
      amount: { currency: "EUR", minorUnits: -200n },
      balance: { currency: "EUR", minorUnits: 220000n },
    });
    expect(rows[1]).toMatchObject({
      completedDate: "2026-04-03",
      description: "Hetzner Online",
      reference: "INV-99",
      type: "DEBIT",
      amount: { currency: "EUR", minorUnits: -4850n },
      balance: { currency: "EUR", minorUnits: 220200n },
    });
    expect(rows[2]).toMatchObject({
      completedDate: "2026-04-02",
      amount: { currency: "EUR", minorUnits: 125050n },
      balance: { currency: "EUR", minorUnits: 225050n },
    });

    // German bank export where "Valuta" is value date and "Währung" is currency
    const germanValutaDateCsv = [
      "Buchungstag;Valuta;Verwendungszweck;Betrag;Währung",
      "01.04.2026;02.04.2026;Miete;-50,00;EUR",
    ].join("\n");
    const valutaInfo = inspectBankCsv(germanValutaDateCsv);
    expect(valutaInfo.suggested.currency).toBe("EUR");
    const valutaRows = readGenericBankCsv(germanValutaDateCsv, {
      accountName: "Sparkasse",
      currency: "EUR",
      currencyColumn: "Währung",
      delimiter: ";",
      numberFormat: "comma",
      dateColumn: "Buchungstag",
      dateFormat: "eu-dot",
      descriptionColumn: "Verwendungszweck",
      amountMode: "signed",
      amountColumn: "Betrag",
    });
    expect(valutaRows[0]?.amount).toEqual({ currency: "EUR", minorUnits: -5000n });
  });

  it("supports French NBSP/space thousands, Swiss apostrophe thousands, tab delimiters, and 3-decimal KWD", () => {
    const frenchTabCsv = [
      "Date\tLibellé\tMontant\tSolde",
      "02.04.2026\tVirement client\t1\u00A0234,56\t2\u202F234,56",
      "03.04.2026\tAbonnement\t-34,56\t2 200,00",
    ].join("\n");

    const info = inspectBankCsv(frenchTabCsv);
    expect(info.detectedDelimiter).toBe("\t");
    const frRows = readGenericBankCsv(frenchTabCsv, {
      accountName: "Qonto EUR",
      currency: "EUR",
      delimiter: "auto",
      numberFormat: "auto",
      dateColumn: "Date",
      dateFormat: "auto",
      descriptionColumn: "Libellé",
      amountMode: "signed",
      amountColumn: "Montant",
      balanceColumn: "Solde",
    });
    expect(frRows[0]?.amount).toEqual({ currency: "EUR", minorUnits: -3456n });
    expect(frRows[1]?.amount).toEqual({ currency: "EUR", minorUnits: 123456n });
    expect(frRows[0]?.balance).toEqual({ currency: "EUR", minorUnits: 220000n });

    const swissCsv = ["Datum;Beschreibung;Betrag (CHF)", "05.04.2026;UBS Client;1'250.75"].join(
      "\n",
    );
    const chfRows = readGenericBankCsv(swissCsv, {
      accountName: "UBS CHF",
      currency: "CHF",
      delimiter: ";",
      numberFormat: "auto",
      dateColumn: "Datum",
      dateFormat: "eu-dot",
      descriptionColumn: "Beschreibung",
      amountMode: "signed",
      amountColumn: "Betrag (CHF)",
    });
    expect(chfRows[0]?.amount).toEqual({ currency: "CHF", minorUnits: 125075n });

    const kwdCsv = ["Date,Description,Amount", "2026-04-05,Kuwait Invoice,12.345"].join("\n");
    // Ambiguous single 3-digit fractional/thousands value must fail closed in auto mode rather than
    // guessing from delimiter (preventing 1,000x inflation), and succeed with explicit numberFormat.
    expect(() =>
      readGenericBankCsv(kwdCsv, {
        accountName: "KWD Account",
        currency: "KWD",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Choose a number format/i);

    const kwdSemiCsv = ["Date;Description;Currency;Amount", "2026-04-04;Invoice;KWD;12.345"].join(
      "\n",
    );
    expect(() =>
      readGenericBankCsv(kwdSemiCsv, {
        accountName: "KWD Account",
        currency: "KWD",
        currencyColumn: "Currency",
        delimiter: "auto",
        numberFormat: "auto",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Choose a number format/i);

    // Mixed-currency CSV where EUR establishes comma format MUST STILL fail closed on ambiguous KWD 12.345
    const mixedCurrencyKwd = [
      "Date;Description;Currency;Amount",
      "2026-04-01;Supplier;EUR;1,25",
      "2026-04-02;Invoice;KWD;12.345",
    ].join("\n");
    expect(() =>
      readGenericBankCsv(mixedCurrencyKwd, {
        accountName: "Multi Currency",
        currency: "EUR",
        currencyColumn: "Currency",
        delimiter: "auto",
        numberFormat: "auto",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Choose a number format/i);

    const eurAmbiguousSemi = [
      "Date;Description;Currency;Amount",
      "2026-04-04;Invoice;EUR;12.345",
    ].join("\n");
    expect(() =>
      readGenericBankCsv(eurAmbiguousSemi, {
        accountName: "EUR Account",
        currency: "EUR",
        delimiter: "auto",
        numberFormat: "auto",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Choose a number format/i);

    const kwdRows = readGenericBankCsv(kwdSemiCsv, {
      accountName: "KWD Account",
      currency: "KWD",
      currencyColumn: "Currency",
      delimiter: "auto",
      numberFormat: "dot",
      dateColumn: "Date",
      dateFormat: "iso",
      descriptionColumn: "Description",
      amountMode: "signed",
      amountColumn: "Amount",
    });
    expect(kwdRows[0]?.amount).toEqual({ currency: "KWD", minorUnits: 12345n });
  });

  it("preserves auto numberFormat from inspection so late decimal rows parse cleanly and rejects conflicting negative signs", () => {
    const lateDecimalCsv = [
      "Date;Description;Currency;Amount",
      "2026-04-01;A;GBP;10",
      "2026-04-02;B;GBP;20",
      "2026-04-03;C;GBP;30",
      "2026-04-04;D;GBP;40",
      "2026-04-05;E;GBP;1.25",
    ].join("\n");
    const inspected = inspectBankCsv(lateDecimalCsv);
    expect(inspected.suggested.numberFormat).toBe("auto");
    const rows = readGenericBankCsv(lateDecimalCsv, {
      accountName: "Late Decimal",
      currency: "GBP",
      delimiter: inspected.suggested.delimiter,
      numberFormat: inspected.suggested.numberFormat,
      dateColumn: inspected.suggested.dateColumn ?? "Date",
      dateFormat: inspected.suggested.dateFormat ?? "auto",
      descriptionColumn: inspected.suggested.descriptionColumn ?? "Description",
      amountMode: "signed",
      amountColumn: inspected.suggested.amountColumn ?? "Amount",
    });
    expect(rows[0]?.amount).toEqual({ currency: "GBP", minorUnits: 125n });

    for (const badSign of ["(12,50-)", "(-12.50)", "(+12.50)", "-12.50-"]) {
      const badCsv = ["Date;Description;Amount", `2026-04-01;Bad Sign;${badSign}`].join("\n");
      expect(() =>
        readGenericBankCsv(badCsv, {
          accountName: "Bad Sign",
          currency: "EUR",
          delimiter: ";",
          numberFormat: badSign.includes(",") ? "comma" : "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount",
        }),
      ).toThrow(/Amount/);
    }
  });

  it("fails closed on mixed dot/comma number formats in auto mode and enforces explicit numberFormat", () => {
    const mixedCsv = [
      "Date;Description;Amount",
      "01.04.2026;Row A;12.34",
      "02.04.2026;Row B;56,78",
    ].join("\n");
    expect(() =>
      readGenericBankCsv(mixedCsv, {
        accountName: "Mixed",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "auto",
        dateColumn: "Date",
        dateFormat: "eu-dot",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/mixes decimal dot and decimal comma/i);

    const commaOnly = ["Date;Description;Amount", "01.04.2026;Row A;56,78"].join("\n");
    expect(() =>
      readGenericBankCsv(commaOnly, {
        accountName: "Strict Dot",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "eu-dot",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Amount/);
  });

  it("supports per-row currencyColumn and reconciles running balances independently per currency", () => {
    const multiCurrencyCsv = [
      "Date;Description;Valuta;Amount;Balance",
      "01.04.2026;EU Client;EUR;1.000,00;1.000,00",
      "01.04.2026;UK Client;GBP;500,00;500,00",
      "02.04.2026;EU Host;EUR;-150,25;849,75",
      "02.04.2026;UK SaaS;GBP;-50,00;450,00",
    ].join("\n");

    const info = inspectBankCsv(multiCurrencyCsv);
    expect(info.detectedDelimiter).toBe(";");
    expect(info.suggested.currencyColumn).toBe("Valuta");
    expect(info.suggested.currency).toBeUndefined();

    const rows = readGenericBankCsv(multiCurrencyCsv, {
      accountName: "Wise Multi",
      currency: "GBP",
      currencyColumn: "Valuta",
      delimiter: "auto",
      numberFormat: "auto",
      dateColumn: "Date",
      dateFormat: "eu-dot",
      descriptionColumn: "Description",
      amountMode: "signed",
      amountColumn: "Amount",
      balanceColumn: "Balance",
    });

    expect(rows).toHaveLength(4);
    expect(
      rows.filter((r) => r.amount.currency === "EUR").map((r) => r.balance.minorUnits),
    ).toEqual([84975n, 100000n]);
    expect(
      rows.filter((r) => r.amount.currency === "GBP").map((r) => r.balance.minorUnits),
    ).toEqual([45000n, 50000n]);

    // A balance break inside one currency still fails closed
    const brokenMulti = [
      "Date;Description;Valuta;Amount;Balance",
      "01.04.2026;EU Client;EUR;1.000,00;1.000,00",
      "01.04.2026;UK Client;GBP;500,00;500,00",
      "02.04.2026;EU Host;EUR;-150,25;999,99",
      "02.04.2026;UK SaaS;GBP;-50,00;450,00",
    ].join("\n");
    expect(() =>
      readGenericBankCsv(brokenMulti, {
        accountName: "Wise Multi",
        currency: "GBP",
        currencyColumn: "Valuta",
        delimiter: ";",
        numberFormat: "comma",
        dateColumn: "Date",
        dateFormat: "eu-dot",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
        balanceColumn: "Balance",
      }),
    ).toThrow(/EUR/);
  });

  it("rejects mixed or malformed Valuta columns instead of silently relabelling money as GBP", () => {
    const mixedCurrencyAndText = [
      "Date;Description;Valuta;Amount",
      "2026-04-01;EU client;EUR;10.00",
      "2026-04-02;US client;US dollars;20.00",
    ].join("\n");
    const textInspect = inspectBankCsv(mixedCurrencyAndText);
    expect(textInspect.suggested.currency).toBeUndefined();
    expect(textInspect.suggested.currencyColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(mixedCurrencyAndText, {
        accountName: "Mixed Valuta",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Valuta/);

    const mixedCurrencyAndDate = [
      "Date;Description;Valuta;Amount",
      "2026-04-01;EU client;EUR;10.00",
      "2026-04-02;DE client;02.04.2026;20.00",
    ].join("\n");
    const dateInspect = inspectBankCsv(mixedCurrencyAndDate);
    expect(dateInspect.suggested.currency).toBeUndefined();
    expect(dateInspect.suggested.currencyColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(mixedCurrencyAndDate, {
        accountName: "Mixed Valuta Date",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Valuta/);

    // A malformed Valuta value past the 4-row preview sample must also suppress currency suggestion
    const lateMalformed = [
      "Date;Description;Valuta;Amount",
      "2026-04-01;Row 1;EUR;10.00",
      "2026-04-02;Row 2;EUR;10.00",
      "2026-04-03;Row 3;EUR;10.00",
      "2026-04-04;Row 4;EUR;10.00",
      "2026-04-05;Row 5;US dollars;10.00",
    ].join("\n");
    const lateInspect = inspectBankCsv(lateMalformed);
    expect(lateInspect.suggested.currency).toBeUndefined();
    expect(lateInspect.suggested.currencyColumn).toBeUndefined();

    // Currency-suffixed or mixed-format Valuta dates must fail closed instead of being ignored
    const suffixedValuta = [
      "Date;Description;Valuta;Amount",
      "2026-03-01;A;2026-03-01 EUR;10.00",
      "2026-03-02;B;02.03.2026 USD;20.00",
    ].join("\n");
    expect(inspectBankCsv(suffixedValuta).suggested.currency).toBeUndefined();
    expect(() =>
      readGenericBankCsv(suffixedValuta, {
        accountName: "Suffixed Valuta",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Valuta/);

    const mixedDateFormatsValuta = [
      "Date;Description;Valuta;Amount",
      "2026-03-01;A;2026-03-01;10.00",
      "2026-03-02;B;02.03.2026;20.00",
    ].join("\n");
    expect(inspectBankCsv(mixedDateFormatsValuta).suggested.currency).toBeUndefined();
    expect(() =>
      readGenericBankCsv(mixedDateFormatsValuta, {
        accountName: "Mixed Date Formats Valuta",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Valuta/);

    // Mixed date separators ("2026/03-01"), non-exact month names ("1 Marchusd 2026"), and
    // currency-suffixed dates ("2026-03-01 EUR") must fail closed BOTH in automatic Valuta
    // classification AND when Valuta is explicitly mapped as dateColumn.
    for (const badValuta of ["2026/03-01", "1 Marchusd 2026", "2026-03-01 EUR"]) {
      const badDateCsv = [
        "Date;Description;Valuta;Amount",
        `2026-03-01;Item;${badValuta};10.00`,
      ].join("\n");
      const badInspect = inspectBankCsv(badDateCsv);
      expect(badInspect.suggested.currency).toBeUndefined();
      expect(badInspect.currencyAmbiguous).toBe(true);
      expect(() =>
        readGenericBankCsv(badDateCsv, {
          accountName: "Malformed Valuta Date",
          currency: "GBP",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount",
        }),
      ).toThrow(/Valuta/);
      expect(() =>
        readGenericBankCsv(badDateCsv, {
          accountName: "Explicit Valuta Date",
          currency: "GBP",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Valuta",
          dateFormat: "auto",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount",
        }),
      ).toThrow(/Valuta/);
    }
  });

  it("validates currency symbols against resolved row currencies and never suggests GBP for euro, yen, or dollar symbols", () => {
    const euroCsv = ["Date;Description;Amount", "2026-03-01;Supplier;€1.234,56"].join("\n");
    expect(inspectBankCsv(euroCsv).suggested.currency).toBe("EUR");
    expect(() =>
      readGenericBankCsv(euroCsv, {
        accountName: "Euro As GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "comma",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Amount/);
    expect(
      readGenericBankCsv(euroCsv, {
        accountName: "Euro Correct",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "comma",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      })[0]?.amount,
    ).toEqual({ currency: "EUR", minorUnits: 123456n });

    const yenCsv = ["Date;Description;Amount", "2026-03-01;Tokyo;¥1000"].join("\n");
    expect(inspectBankCsv(yenCsv).suggested.currency).toBeUndefined();
    expect(() =>
      readGenericBankCsv(yenCsv, {
        accountName: "Yen As GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/Amount/);
    expect(
      readGenericBankCsv(yenCsv, {
        accountName: "Yen Correct",
        currency: "JPY",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      })[0]?.amount,
    ).toEqual({ currency: "JPY", minorUnits: 1000n });

    // Contradictory symbol in explicit currency-column CSV and in debit/credit/balance columns
    const symbolMismatchCol = [
      "Date;Description;Currency;Amount;Balance",
      "2026-03-01;Client;GBP;€100,00;£100,00",
    ].join("\n");
    expect(() =>
      readGenericBankCsv(symbolMismatchCol, {
        accountName: "Mismatch",
        currency: "GBP",
        currencyColumn: "Currency",
        delimiter: ";",
        numberFormat: "comma",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
        balanceColumn: "Balance",
      }),
    ).toThrow(/Amount/);

    const balanceSymbolMismatch = [
      "Date;Description;Debit;Credit;Balance",
      "2026-03-01;Client;;£100.00;€100.00",
    ].join("\n");
    expect(inspectBankCsv(balanceSymbolMismatch).suggested.currency).toBeUndefined();
    expect(() =>
      readGenericBankCsv(balanceSymbolMismatch, {
        accountName: "Balance Mismatch",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "split",
        debitColumn: "Debit",
        creditColumn: "Credit",
        balanceColumn: "Balance",
      }),
    ).toThrow(/Balance/);

    // Currency symbols in monetary column headers must also be detected and enforced
    const euroHeaderCsv = ["Date;Description;Amount (€)", "2026-03-01;Supplier;1.234,56"].join(
      "\n",
    );
    expect(inspectBankCsv(euroHeaderCsv).suggested.currency).toBe("EUR");
    expect(() =>
      readGenericBankCsv(euroHeaderCsv, {
        accountName: "Euro Header As GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "comma",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (€)",
      }),
    ).toThrow(/supported currency/);

    const dollarHeaderCsv = ["Date;Description;Amount ($)", "2026-03-01;Vendor;123.45"].join("\n");
    const dollarInspect = inspectBankCsv(dollarHeaderCsv);
    expect(dollarInspect.suggested.currency).toBeUndefined();
    expect(dollarInspect.currencyAmbiguous).toBe(true);
    expect(() =>
      readGenericBankCsv(dollarHeaderCsv, {
        accountName: "Dollar Header As GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount ($)",
      }),
    ).toThrow(/supported currency/);

    const euroBalanceHeaderCsv = [
      "Date;Description;Amount;Balance (€)",
      "2026-03-01;Vendor;23.45;23.45",
    ].join("\n");
    expect(inspectBankCsv(euroBalanceHeaderCsv).suggested.currency).toBe("EUR");
    expect(() =>
      readGenericBankCsv(euroBalanceHeaderCsv, {
        accountName: "Euro Balance Header As GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
        balanceColumn: "Balance (€)",
      }),
    ).toThrow(/supported currency/);

    // Full-width and other Unicode currency symbols (￥, ＄, ₹, ₩, ₽) must never silently import as GBP
    for (const [header, expectedSuggested, expectedAmbiguous] of [
      ["Amount (￥)", undefined, true],
      ["Amount (＄)", undefined, true],
      ["Amount (₹)", "INR", undefined],
      ["Amount (₩)", "KRW", undefined],
      ["Amount (₽)", undefined, true],
    ] as const) {
      const symCsv = [`Date;Description;${header}`, "2026-03-01;Vendor;123"].join("\n");
      const symInfo = inspectBankCsv(symCsv);
      expect(symInfo.suggested.currency).toBe(expectedSuggested);
      expect(symInfo.currencyAmbiguous).toBe(expectedAmbiguous);
      expect(() =>
        readGenericBankCsv(symCsv, {
          accountName: "Unicode Header As GBP",
          currency: "GBP",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: header,
        }),
      ).toThrow(/supported currency/);
    }

    // Explicit currency column conflicting with a full-width or Unicode symbol header fails in both inspection and parsing
    const conflictHeaderAndCol = [
      "Date;Description;Amount (€);Currency",
      "2026-03-01;Supplier;123;GBP",
    ].join("\n");
    const conflictInfo = inspectBankCsv(conflictHeaderAndCol);
    expect(conflictInfo.suggested.currency).toBeUndefined();
    expect(conflictInfo.suggested.currencyColumn).toBeUndefined();
    expect(conflictInfo.currencyAmbiguous).toBe(true);
    expect(() =>
      readGenericBankCsv(conflictHeaderAndCol, {
        accountName: "Conflict Col",
        currency: "GBP",
        currencyColumn: "Currency",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (€)",
      }),
    ).toThrow(/supported currency/);

    const fullWidthConflictCol = [
      "Date;Description;Amount (￥);Currency",
      "2026-03-01;Supplier;123;GBP",
    ].join("\n");
    expect(inspectBankCsv(fullWidthConflictCol).currencyAmbiguous).toBe(true);
    expect(() =>
      readGenericBankCsv(fullWidthConflictCol, {
        accountName: "Full-width Yen Conflict",
        currency: "GBP",
        currencyColumn: "Currency",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (￥)",
      }),
    ).toThrow(/supported currency/);

    // Unmapped conversion columns must never override or resolve the selected amount column's currency
    const convertedColCsv = [
      "Date;Description;Amount ($);Converted amount (CAD)",
      "2026-03-01;Supplier;100;140",
    ].join("\n");
    const convertedInfo = inspectBankCsv(convertedColCsv);
    expect(convertedInfo.suggested.amountColumn).toBe("Amount ($)");
    expect(convertedInfo.suggested.currency).toBeUndefined();
    expect(convertedInfo.currencyAmbiguous).toBe(true);

    const convertedEuroCsv = [
      "Date;Description;Amount;Converted amount (€)",
      "2026-03-01;Supplier;100;115",
    ].join("\n");
    const convertedEuroInfo = inspectBankCsv(convertedEuroCsv);
    expect(convertedEuroInfo.suggested.amountColumn).toBe("Amount");
    expect(convertedEuroInfo.suggested.currency).toBeUndefined();
    expect(convertedEuroInfo.currencyAmbiguous).toBeUndefined();

    // Compound currency symbols (E£, CA$, R$) keep their narrower currency compatibility
    const egpCsv = ["Date;Description;Amount (E£)", "2026-03-01;Cairo;100"].join("\n");
    expect(inspectBankCsv(egpCsv).suggested.currency).toBe("EGP");
    expect(() =>
      readGenericBankCsv(egpCsv, {
        accountName: "EGP As GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (E£)",
      }),
    ).toThrow(/supported currency/);

    for (const [header, badCurrency] of [
      ["Amount (CA$)", "USD"],
      ["Amount (R$)", "CAD"],
    ] as const) {
      const compoundCsv = [
        `Date;Description;${header};Currency`,
        `2026-03-01;Vendor;100;${badCurrency}`,
      ].join("\n");
      const compInfo = inspectBankCsv(compoundCsv);
      expect(compInfo.suggested.currency).toBeUndefined();
      expect(compInfo.currencyAmbiguous).toBe(true);
      expect(() =>
        readGenericBankCsv(compoundCsv, {
          accountName: "Compound Conflict",
          currency: badCurrency,
          currencyColumn: "Currency",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: header,
        }),
      ).toThrow(/supported currency/);
    }

    // Embedded currency symbols inside numeric cores (e.g. "1€2", "1₽2", "1₽3") must flag ambiguity during inspection
    for (const embeddedCsv of [
      "Date;Description;Amount\n2026-03-01;Bad;1€2",
      "Date;Description;Amount (€)\n2026-03-01;Bad;1₽2",
      "Date;Description;Currency;Amount\n2026-03-01;A;EUR;10\n2026-03-02;B;GBP;1₽3",
    ]) {
      const embInfo = inspectBankCsv(embeddedCsv);
      expect(embInfo.suggested.currency).toBeUndefined();
      expect(embInfo.suggested.currencyColumn).toBeUndefined();
      expect(embInfo.currencyAmbiguous).toBe(true);
    }

    // Symbols immediately following header words (Amount€) or long unknown prefixes (ABCD$, ABCD£)
    // must never be dropped silently.
    const adjacentEuroCsv = ["Date;Description;Amount€", "2026-03-01;Vendor;100"].join("\n");
    expect(inspectBankCsv(adjacentEuroCsv).suggested.currency).toBe("EUR");
    expect(() =>
      readGenericBankCsv(adjacentEuroCsv, {
        accountName: "Adjacent Euro As GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount€",
      }),
    ).toThrow(/supported currency/);

    for (const badPrefixedHeader of ["Amount (ABCD$)", "Amount (ABCD£)"]) {
      const badPrefixedCsv = [
        `Date;Description;${badPrefixedHeader}`,
        "2026-03-01;Vendor;100",
      ].join("\n");
      const badPrefixedInfo = inspectBankCsv(badPrefixedCsv);
      expect(badPrefixedInfo.suggested.currency).toBeUndefined();
      expect(badPrefixedInfo.currencyAmbiguous).toBe(true);
      expect(() =>
        readGenericBankCsv(badPrefixedCsv, {
          accountName: "Bad Prefixed",
          currency: "GBP",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: badPrefixedHeader,
        }),
      ).toThrow(/supported currency/);
    }
  });

  it("auto-maps split Debit/Credit Amount columns and rejects separate debit/credit direction indicator columns", () => {
    const splitHeaderCsv = [
      "Date;Description;Debit Amount (€);Credit Amount (€)",
      "2026-03-01;Supplier;123;0",
      "2026-03-02;Client;0;456",
    ].join("\n");
    const splitInfo = inspectBankCsv(splitHeaderCsv);
    expect(splitInfo.suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Debit Amount (€)",
      creditColumn: "Credit Amount (€)",
      currency: "EUR",
    });
    expect(splitInfo.suggested.amountColumn).toBeUndefined();
    const splitRows = readGenericBankCsv(splitHeaderCsv, {
      accountName: "Euro Split",
      currency: "EUR",
      delimiter: ";",
      numberFormat: "dot",
      dateColumn: "Date",
      dateFormat: "iso",
      descriptionColumn: "Description",
      amountMode: "split",
      debitColumn: "Debit Amount (€)",
      creditColumn: "Credit Amount (€)",
    });
    expect(splitRows.map((r) => [r.description, r.amount.minorUnits])).toEqual([
      ["Client", 45600n],
      ["Supplier", -12300n],
    ]);

    // Dutch ING-style separate direction indicator ("Af Bij") must not auto-map as signed or reverse debits
    const ingCsv = [
      "Datum;Naam / Omschrijving;Af Bij;Bedrag (EUR)",
      "01.03.2026;Supplier;Af;12,34",
      "02.03.2026;Client;Bij;50,00",
    ].join("\n");
    const ingInfo = inspectBankCsv(ingCsv);
    expect(ingInfo.suggested.amountColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(ingCsv, {
        accountName: "ING NL",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "comma",
        dateColumn: "Datum",
        dateFormat: "eu-dot",
        descriptionColumn: "Naam / Omschrijving",
        amountMode: "signed",
        amountColumn: "Bedrag (EUR)",
      }),
    ).toThrow(/Af Bij/);

    // Competing conversion or unsigned Amount columns must never override a recognised Debit/Credit pair
    const splitWithConverted = [
      "Date;Description;Debit Amount (€);Credit Amount (€);Converted amount (CAD)",
      "2026-03-01;Supplier;12;0;18",
      "2026-03-02;Client;0;50;75",
    ].join("\n");
    expect(inspectBankCsv(splitWithConverted).suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Debit Amount (€)",
      creditColumn: "Credit Amount (€)",
      currency: "EUR",
    });

    // Standalone Debit Amount column must never auto-map as a signed amount
    const standaloneDebit = ["Date;Description;Debit Amount (€)", "2026-03-01;Supplier;12"].join(
      "\n",
    );
    expect(inspectBankCsv(standaloneDebit).suggested.amountColumn).toBeUndefined();

    // Unfamiliar direction tokens (DBIT/CRDT) must fail closed in both inspection and parsing
    const unfamiliarDirCsv = [
      "Date;Description;Amount (€);Debit/Credit",
      "2026-03-01;Supplier;12;DBIT",
      "2026-03-02;Client;50;CRDT",
    ].join("\n");
    expect(inspectBankCsv(unfamiliarDirCsv).suggested.amountColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(unfamiliarDirCsv, {
        accountName: "Unfamiliar Dir",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (€)",
      }),
    ).toThrow(/Debit\/Credit/);

    // Mapping Af Bij as referenceColumn must NOT bypass direction validation
    expect(() =>
      readGenericBankCsv(ingCsv, {
        accountName: "ING Ref Bypass",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "comma",
        dateColumn: "Datum",
        dateFormat: "eu-dot",
        descriptionColumn: "Naam / Omschrijving",
        referenceColumn: "Af Bij",
        amountMode: "signed",
        amountColumn: "Bedrag (EUR)",
      }),
    ).toThrow(/Af Bij/);

    // Negative credit in any recognised direction header family must be blocked in BOTH inspection and parsing
    for (const [header, creditToken] of [
      ["Af Bij", "Bij"],
      ["Debit/Credit", "Credit"],
      ["D/C", "C"],
      ["Soll/Haben", "H"],
      ["Dr/Cr", "CR"],
    ] as const) {
      const negCreditCsv = [
        `Date;Description;Amount (€);${header}`,
        `2026-03-01;Client;-12;${creditToken}`,
      ].join("\n");
      expect(inspectBankCsv(negCreditCsv).suggested.amountColumn).toBeUndefined();
      expect(() =>
        readGenericBankCsv(negCreditCsv, {
          accountName: "Neg Credit",
          currency: "EUR",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount (€)",
        }),
      ).toThrow();
    }

    // Multiple direction columns: contradictory evidence in a second direction column is still caught
    const multiDirCsv = [
      "Date;Description;Amount (€);D/C;Af Bij",
      "2026-03-01;Supplier;-12;D;Bij",
    ].join("\n");
    expect(inspectBankCsv(multiDirCsv).suggested.amountColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(multiDirCsv, {
        accountName: "Multi Dir",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (€)",
      }),
    ).toThrow(/Af Bij/);

    // Directional qualifiers anywhere in a header (Amount (Debit), Transaction Debit Amount (€))
    // must never be ranked ahead of Amount or mapped as signed amounts.
    const amountPlusDebit = [
      "Date;Description;Amount;Amount (Debit)",
      "2026-03-01;Supplier;-12;12",
    ].join("\n");
    expect(inspectBankCsv(amountPlusDebit).suggested).toMatchObject({
      amountMode: "signed",
      amountColumn: "Amount",
    });

    const parenSplit = [
      "Date;Description;Amount (Debit);Amount (Credit)",
      "2026-03-01;Supplier;12;0",
      "2026-03-02;Client;0;50",
    ].join("\n");
    expect(inspectBankCsv(parenSplit).suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Amount (Debit)",
      creditColumn: "Amount (Credit)",
    });

    const txDebitCredit = [
      "Date;Description;Transaction Debit Amount (€);Transaction Credit Amount (€)",
      "2026-03-01;Supplier;12;0",
      "2026-03-02;Client;0;50",
    ].join("\n");
    expect(inspectBankCsv(txDebitCredit).suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Transaction Debit Amount (€)",
      creditColumn: "Transaction Credit Amount (€)",
      currency: "EUR",
    });

    // Direction flags (Debit flag / Credit flag) must never become monetary split columns
    const flagCsv = [
      "Date;Description;Amount;Debit flag;Credit flag",
      "2026-03-01;Supplier;-12;1;0",
      "2026-03-02;Client;50;0;1",
    ].join("\n");
    const flagInfo = inspectBankCsv(flagCsv);
    expect(flagInfo.suggested.debitColumn).toBeUndefined();
    expect(flagInfo.suggested.creditColumn).toBeUndefined();
    expect(flagInfo.suggested.amountColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(flagCsv, {
        accountName: "Flag Split Attempt",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "split",
        debitColumn: "Debit flag",
        creditColumn: "Credit flag",
      }),
    ).toThrow(/Debit flag/);

    // Split mode with a contradictory D/C column (Credit=12 with D/C=D) must be blocked in both inspection and parsing
    const splitDirConflict = ["Date;Description;Debit;Credit;D/C", "2026-03-01;Client;0;12;D"].join(
      "\n",
    );
    expect(inspectBankCsv(splitDirConflict).suggested.debitColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(splitDirConflict, {
        accountName: "Split Conflict",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "split",
        debitColumn: "Debit",
        creditColumn: "Credit",
      }),
    ).toThrow(/D\/C/);

    // Blank D/C column alongside unsigned amounts must fail closed in both inspection and parsing
    const blankDirUnsigned = ["Date;Description;Amount;D/C", "2026-03-01;Supplier;12;"].join("\n");
    expect(inspectBankCsv(blankDirUnsigned).suggested.amountColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(blankDirUnsigned, {
        accountName: "Blank Dir",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      }),
    ).toThrow(/D\/C/);
  });

  it("normalises full-width compound prefixes, fails closed on non-ASCII compound prefixes, recognises underscore/abbreviated directional headers, excludes ancillary fees, and blocks manual indicator mapping", () => {
    // Full-width compound prefixes ("Ｅ£" -> EGP, "ＵＳ＄" -> USD) and non-ASCII unknown prefixes ("ABÇÐ£")
    const fullWidthEgp = ["Date;Description;Amount (Ｅ£)", "2026-03-01;Cairo;100"].join("\n");
    expect(inspectBankCsv(fullWidthEgp).suggested.currency).toBe("EGP");
    expect(() =>
      readGenericBankCsv(fullWidthEgp, {
        accountName: "FW EGP as GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (Ｅ£)",
      }),
    ).toThrow(/supported currency/);

    const fullWidthUsdVsCad = [
      "Date;Description;Currency;Amount (ＵＳ＄)",
      "2026-03-01;Toronto;CAD;100",
    ].join("\n");
    expect(inspectBankCsv(fullWidthUsdVsCad).suggested.currency).toBeUndefined();
    expect(inspectBankCsv(fullWidthUsdVsCad).currencyAmbiguous).toBe(true);
    expect(() =>
      readGenericBankCsv(fullWidthUsdVsCad, {
        accountName: "FW USD as CAD",
        currency: "CAD",
        currencyColumn: "Currency",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (ＵＳ＄)",
      }),
    ).toThrow(/supported currency/);

    const accentedUnknownPrefix = ["Date;Description;Amount (ABÇÐ£)", "2026-03-01;Vendor;100"].join(
      "\n",
    );
    expect(inspectBankCsv(accentedUnknownPrefix).suggested.currency).toBeUndefined();
    expect(inspectBankCsv(accentedUnknownPrefix).currencyAmbiguous).toBe(true);
    expect(() =>
      readGenericBankCsv(accentedUnknownPrefix, {
        accountName: "Unknown Accented Prefix",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (ABÇÐ£)",
      }),
    ).toThrow(/supported currency/);

    // Underscore-separated and abbreviated directional headers must auto-map as split, never reversed signed
    for (const [debitHdr, creditHdr] of [
      ["Amount_Debit", "Amount_Credit"],
      ["Amount (Dr)", "Amount (Cr)"],
    ] as const) {
      const dirSplitCsv = [
        `Date;Description;${debitHdr};${creditHdr}`,
        "2026-03-01;Supplier;12;0",
      ].join("\n");
      const info = inspectBankCsv(dirSplitCsv);
      expect(info.suggested).toMatchObject({
        amountMode: "split",
        debitColumn: debitHdr,
        creditColumn: creditHdr,
      });
      expect(info.suggested.amountColumn).toBeUndefined();
      const parsed = readGenericBankCsv(dirSplitCsv, {
        accountName: "Directional Split",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "split",
        debitColumn: debitHdr,
        creditColumn: creditHdr,
      });
      expect(parsed[0]?.amount).toEqual({ currency: "GBP", minorUnits: -1200n });
    }

    // Standalone directional header with underscore/abbreviation must withhold automatic signed selection
    expect(
      inspectBankCsv("Date;Description;Amount_Debit\n2026-03-01;Supplier;12").suggested
        .amountColumn,
    ).toBeUndefined();
    expect(
      inspectBankCsv("Date;Description;Amount (Dr)\n2026-03-01;Supplier;12").suggested.amountColumn,
    ).toBeUndefined();

    // Qualified flag/indicator columns must never replace Amount as split monetary columns
    for (const [flagA, flagB] of [
      ["Transaction Debit Flag", "Transaction Credit Flag"],
      ["Transaction Debit Indicator", "Transaction Credit Indicator"],
    ] as const) {
      const qualFlagCsv = [
        `Date;Description;Amount;${flagA};${flagB}`,
        "2026-03-01;Supplier;-12;1;0",
      ].join("\n");
      const flagInfo = inspectBankCsv(qualFlagCsv);
      expect(flagInfo.suggested.debitColumn).toBeUndefined();
      expect(flagInfo.suggested.creditColumn).toBeUndefined();
      expect(flagInfo.suggested.amountColumn).toBeUndefined();
    }

    // Ancillary debit/credit fees must never replace Amount as split columns
    const feeCsv = [
      "Date;Description;Amount;Card Debit Fee;Card Credit Fee",
      "2026-03-01;Supplier;-12;1;0",
    ].join("\n");
    const feeInfo = inspectBankCsv(feeCsv);
    expect(feeInfo.suggested).toMatchObject({
      amountMode: "signed",
      amountColumn: "Amount",
    });
    expect(feeInfo.suggested.debitColumn).toBeUndefined();
    expect(
      readGenericBankCsv(feeCsv, {
        accountName: "Card Fee Safe",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount",
      })[0]?.amount,
    ).toEqual({ currency: "GBP", minorUnits: -1200n });

    // Manual mapping of any direction-indicator header as signed amount or balance must be rejected
    for (const indicatorHeader of ["Debit flag", "D/C", "Af Bij", "Transaction Debit Indicator"]) {
      const bypassCsv = [
        `Date;Description;Amount;${indicatorHeader}`,
        "2026-03-01;Supplier;-12;1",
      ].join("\n");
      expect(() =>
        readGenericBankCsv(bypassCsv, {
          accountName: "Manual Signed Bypass",
          currency: "GBP",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: indicatorHeader,
        }),
      ).toThrow();
    }

    // Underscore-separated currency tokens (supported and unsupported) are detected and enforced
    for (const [debitHdr, creditHdr] of [
      ["Amount_Debit_USD", "Amount_Credit_USD"],
      ["Soll_USD", "Haben_USD"],
    ] as const) {
      const underscoreUsd = [
        `Date;Description;${debitHdr};${creditHdr}`,
        "2026-03-01;Supplier;12;0",
      ].join("\n");
      const info = inspectBankCsv(underscoreUsd);
      expect(info.suggested).toMatchObject({
        amountMode: "split",
        debitColumn: debitHdr,
        creditColumn: creditHdr,
        currency: "USD",
      });
      expect(() =>
        readGenericBankCsv(underscoreUsd, {
          accountName: "Wrong GBP",
          currency: "GBP",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "split",
          debitColumn: debitHdr,
          creditColumn: creditHdr,
        }),
      ).toThrow(/supported currency/);
      expect(
        readGenericBankCsv(underscoreUsd, {
          accountName: "Correct USD",
          currency: "USD",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "split",
          debitColumn: debitHdr,
          creditColumn: creditHdr,
        })[0]?.amount,
      ).toEqual({ currency: "USD", minorUnits: -1200n });
    }

    const underscoreUnsupported = ["Date;Description;Amount_CLF", "2026-03-01;Vendor;100"].join(
      "\n",
    );
    expect(inspectBankCsv(underscoreUnsupported).suggested.currency).toBeUndefined();
    expect(inspectBankCsv(underscoreUnsupported).currencyAmbiguous).toBe(true);
    expect(() =>
      readGenericBankCsv(underscoreUnsupported, {
        accountName: "CLF",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount_CLF",
      }),
    ).toThrow(/supported currency/);

    // Symmetric directional pairs (Amount_Out/Amount_In, Amount (D)/Amount (C)) map as split, never dropping debits
    for (const [debitHdr, creditHdr] of [
      ["Amount_Out", "Amount_In"],
      ["Amount (D)", "Amount (C)"],
    ] as const) {
      const symDirCsv = [
        `Date;Description;${debitHdr};${creditHdr}`,
        "2026-03-01;Supplier;12;0",
      ].join("\n");
      const info = inspectBankCsv(symDirCsv);
      expect(info.suggested).toMatchObject({
        amountMode: "split",
        debitColumn: debitHdr,
        creditColumn: creditHdr,
      });
      expect(info.suggested.amountColumn).toBeUndefined();
      expect(
        readGenericBankCsv(symDirCsv, {
          accountName: "Symmetric Split",
          currency: "GBP",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "split",
          debitColumn: debitHdr,
          creditColumn: creditHdr,
        })[0]?.amount,
      ).toEqual({ currency: "GBP", minorUnits: -1200n });
    }

    // Standalone directional Amount (D) / Amount_Out / Amount_In must withhold signed auto-selection
    for (const singleDir of ["Amount (D)", "Amount_Out", "Amount_In"]) {
      expect(
        inspectBankCsv(`Date;Description;${singleDir}\n2026-03-01;Supplier;12`).suggested
          .amountColumn,
      ).toBeUndefined();
    }

    // Ancillary fee/balance headers must never replace the signed transaction amount
    const feeSignedCsv = [
      "Date;Description;Amount (Fees);Amount",
      "2026-03-01;Supplier;1;-100",
    ].join("\n");
    expect(inspectBankCsv(feeSignedCsv).suggested).toMatchObject({
      amountMode: "signed",
      amountColumn: "Amount",
    });

    const feeBeforeTxCsv = [
      "Date;Description;Fee Amount;Transaction Amount",
      "2026-03-01;Supplier;1;-100",
    ].join("\n");
    expect(inspectBankCsv(feeBeforeTxCsv).suggested).toMatchObject({
      amountMode: "signed",
      amountColumn: "Transaction Amount",
    });

    // Balance-only file must never select Balance as signed amountColumn
    const balanceOnlyCsv = ["Date;Description;Balance Amount", "2026-03-01;Supplier;100"].join(
      "\n",
    );
    expect(inspectBankCsv(balanceOnlyCsv).suggested.amountColumn).toBeUndefined();

    // Lowercase underscore-separated currency suffixes (including English collision words like try/pen)
    const lowerTryCsv = ["Date;Description;Amount_try", "2026-03-01;Istanbul;100"].join("\n");
    expect(inspectBankCsv(lowerTryCsv).suggested.currency).toBe("TRY");
    expect(() =>
      readGenericBankCsv(lowerTryCsv, {
        accountName: "TRY as GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount_try",
      }),
    ).toThrow(/supported currency/);

    const lowerPenCsv = ["Date;Description;Amount_pen", "2026-03-01;Lima;100"].join("\n");
    expect(inspectBankCsv(lowerPenCsv).suggested.currency).toBe("PEN");
    expect(() =>
      readGenericBankCsv(lowerPenCsv, {
        accountName: "PEN as GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount_pen",
      }),
    ).toThrow(/supported currency/);

    const lowerBobCsv = ["Date;Description;Amount_bob", "2026-03-01;La Paz;100"].join("\n");
    expect(inspectBankCsv(lowerBobCsv).suggested.currency).toBeUndefined();
    expect(inspectBankCsv(lowerBobCsv).currencyAmbiguous).toBe(true);
    expect(() =>
      readGenericBankCsv(lowerBobCsv, {
        accountName: "BOB as GBP",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount_bob",
      }),
    ).toThrow(/supported currency/);

    const sollTryCsv = ["Date;Description;Soll_try;Haben_try", "2026-03-01;Supplier;12;0"].join(
      "\n",
    );
    expect(inspectBankCsv(sollTryCsv).suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Soll_try",
      creditColumn: "Haben_try",
      currency: "TRY",
    });

    // Paired "Amount out EUR;Amount in EUR" resolves as split EUR while standalone "AMOUNT IN EUR" stays signed EUR
    const pairedOutInEur = [
      "Date;Description;Amount out EUR;Amount in EUR",
      "2026-03-01;Supplier;12;0",
    ].join("\n");
    expect(inspectBankCsv(pairedOutInEur).suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Amount out EUR",
      creditColumn: "Amount in EUR",
      currency: "EUR",
    });
    expect(
      readGenericBankCsv(pairedOutInEur, {
        accountName: "Paired Out In EUR",
        currency: "EUR",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "split",
        debitColumn: "Amount out EUR",
        creditColumn: "Amount in EUR",
      })[0]?.amount,
    ).toEqual({ currency: "EUR", minorUnits: -1200n });

    const upperAmountInEur = ["Date;Description;AMOUNT IN EUR", "2026-03-01;Supplier;-12"].join(
      "\n",
    );
    expect(inspectBankCsv(upperAmountInEur).suggested).toMatchObject({
      amountMode: "signed",
      amountColumn: "AMOUNT IN EUR",
      currency: "EUR",
    });

    // Combined In/Out and S/H direction columns block unsigned imports in inspection and authoritative parsing
    for (const [dirHeader, dirToken] of [
      ["In/Out", "Out"],
      ["S/H", "S"],
    ] as const) {
      const combDirCsv = [
        `Date;Description;Amount;${dirHeader};Currency`,
        `2026-03-01;Supplier;12;${dirToken};EUR`,
      ].join("\n");
      expect(inspectBankCsv(combDirCsv).suggested.amountColumn).toBeUndefined();
      expect(() =>
        readGenericBankCsv(combDirCsv, {
          accountName: "Combined Dir",
          currency: "EUR",
          currencyColumn: "Currency",
          delimiter: ";",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount",
        }),
      ).toThrow();
    }

    // European fee columns (French/German) and competing fallback monetary columns must never replace the transaction amount
    const frenchFeeCsv = [
      "Date;Description;Montant des frais;Montant de la transaction;Devise",
      "2026-03-01;Supplier;1;-100;EUR",
    ].join("\n");
    expect(inspectBankCsv(frenchFeeCsv).suggested).toMatchObject({
      amountMode: "signed",
      amountColumn: "Montant de la transaction",
      currency: "EUR",
    });

    const germanFeeCsv = [
      "Date;Description;Gebührenbetrag;Buchungsbetrag;Währung",
      "2026-03-01;Supplier;1;-100;EUR",
    ].join("\n");
    expect(inspectBankCsv(germanFeeCsv).suggested).toMatchObject({
      amountMode: "signed",
      amountColumn: "Buchungsbetrag",
      currency: "EUR",
    });

    const competingFallbackCsv = [
      "Date;Description;Extra Montant;Principal Montant;Devise",
      "2026-03-01;Supplier;1;-100;EUR",
    ].join("\n");
    expect(inspectBankCsv(competingFallbackCsv).suggested.amountColumn).toBeUndefined();

    // Valid compound-symbol split ("Debit (C$)" / "Credit (C$)") and parenthesised "Amount (Out)" / "Amount (In)" must succeed
    const cadSplitCsv = ["Date;Description;Debit (C$);Credit (C$)", "2026-03-01;Toronto;12;0"].join(
      "\n",
    );
    expect(inspectBankCsv(cadSplitCsv).suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Debit (C$)",
      creditColumn: "Credit (C$)",
      currency: "CAD",
    });
    expect(
      readGenericBankCsv(cadSplitCsv, {
        accountName: "CAD Split",
        currency: "CAD",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "split",
        debitColumn: "Debit (C$)",
        creditColumn: "Credit (C$)",
      })[0]?.amount,
    ).toEqual({ currency: "CAD", minorUnits: -1200n });

    const parenOutInCsv = [
      "Date;Description;Amount (Out);Amount (In)",
      "2026-03-01;Supplier;12;0",
    ].join("\n");
    const parenOutInInfo = inspectBankCsv(parenOutInCsv);
    expect(parenOutInInfo.suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Amount (Out)",
      creditColumn: "Amount (In)",
    });
    expect(parenOutInInfo.currencyAmbiguous).toBeUndefined();
    expect(
      readGenericBankCsv(parenOutInCsv, {
        accountName: "Paren Out In",
        currency: "GBP",
        delimiter: ";",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "split",
        debitColumn: "Amount (Out)",
        creditColumn: "Amount (In)",
      })[0]?.amount,
    ).toEqual({ currency: "GBP", minorUnits: -1200n });

    // Non-ISO currency-like parenthesised labels (BTC, GBX, CNH) must still fail closed and never import as GBP
    for (const nonIsoCode of ["BTC", "GBX", "CNH"]) {
      const nonIsoCsv = [`Date,Description,Amount (${nonIsoCode})`, "2026-03-01,Supplier,1"].join(
        "\n",
      );
      const info = inspectBankCsv(nonIsoCsv);
      expect(info.suggested.currency).toBeUndefined();
      expect(info.currencyAmbiguous).toBe(true);
      expect(() =>
        readGenericBankCsv(nonIsoCsv, {
          accountName: "Non-ISO",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: `Amount (${nonIsoCode})`,
        }),
      ).toThrow(/supported currency/);
    }

    // Lowercase currency codes inside parentheses/brackets/qualifiers (Amount (in try), Amount in pen (net), Amount [try], Debit (in try)/Credit (in try))
    for (const [header, expectedCurrency] of [
      ["Amount (in try)", "TRY"],
      ["Amount in pen (net)", "PEN"],
      ["Amount [try]", "TRY"],
    ] as const) {
      const ctxCsv = [`Date,Description,${header}`, "2026-03-01,Supplier,100"].join("\n");
      expect(inspectBankCsv(ctxCsv).suggested.currency).toBe(expectedCurrency);
      expect(() =>
        readGenericBankCsv(ctxCsv, {
          accountName: "Lowercase Ctx",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: header,
        }),
      ).toThrow(/supported currency/);
    }
    const splitLowerTry = [
      "Date,Description,Debit (in try),Credit (in try)",
      "2026-03-01,Supplier,12,0",
    ].join("\n");
    expect(inspectBankCsv(splitLowerTry).suggested).toMatchObject({
      amountMode: "split",
      debitColumn: "Debit (in try)",
      creditColumn: "Credit (in try)",
      currency: "TRY",
    });

    // Standalone Sign, ISO 20022 CdtDbtInd, and CRDT/DBIT direction indicators must block unsigned amounts
    for (const [dirHdr, dirVal] of [
      ["Sign", "-"],
      ["CdtDbtInd", "DBIT"],
      ["CRDT/DBIT", "DBIT"],
    ] as const) {
      const indCsv = [
        `Date,Description,Amount,${dirHdr},Currency`,
        `2026-03-01,Supplier,12,${dirVal},EUR`,
      ].join("\n");
      expect(inspectBankCsv(indCsv).suggested.amountColumn).toBeUndefined();
      expect(() =>
        readGenericBankCsv(indCsv, {
          accountName: "Direction Indicator",
          currency: "EUR",
          currencyColumn: "Currency",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount",
        }),
      ).toThrow();
    }

    // Competing monetary columns (Net Amount vs Amount (Gross), Amount (Gross) vs Net Amount After Fees,
    // Amount vs Value (GBP)) and competing split pairs must withhold automatic selection.
    const netVsGrossCsv = [
      "Date,Description,Net Amount,Amount (Gross),Currency",
      "2026-03-01,Supplier,97,100,EUR",
    ].join("\n");
    expect(inspectBankCsv(netVsGrossCsv).suggested.amountColumn).toBeUndefined();

    const grossVsAfterFeesCsv = [
      "Date,Description,Amount (Gross),Net Amount After Fees",
      "2026-03-01,Supplier,100,97",
    ].join("\n");
    expect(inspectBankCsv(grossVsAfterFeesCsv).suggested.amountColumn).toBeUndefined();

    const amountVsValueCsv = [
      "Date,Description,Amount,Value (GBP)",
      "2026-03-01,Supplier,-12,-12",
    ].join("\n");
    expect(inspectBankCsv(amountVsValueCsv).suggested.amountColumn).toBeUndefined();

    const competingSplitsCsv = [
      "Date,Description,Amount,Debit,Credit,Money Out,Money In",
      "2026-03-01,Supplier,12,12,0,12,0",
    ].join("\n");
    const competingSplitsInfo = inspectBankCsv(competingSplitsCsv);
    expect(competingSplitsInfo.suggested.amountColumn).toBeUndefined();
    expect(competingSplitsInfo.suggested.debitColumn).toBeUndefined();
    expect(competingSplitsInfo.suggested.creditColumn).toBeUndefined();

    // Qualified unsupported currencies ("Amount (net in GBX)", "Amount [net in BTC]", "Amount (gross in CNH)") fail closed
    for (const qualHeader of [
      "Amount (net in GBX)",
      "Amount [net in BTC]",
      "Amount (gross in CNH)",
    ]) {
      const qualCsv = [`Date,Description,${qualHeader}`, "2026-03-01,Supplier,12"].join("\n");
      expect(inspectBankCsv(qualCsv).suggested.currency).toBeUndefined();
      expect(inspectBankCsv(qualCsv).currencyAmbiguous).toBe(true);
      expect(() =>
        readGenericBankCsv(qualCsv, {
          accountName: "Qualified Unsupported",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: qualHeader,
        }),
      ).toThrow(/supported currency/);
    }

    // Compact direction headers must be recognised regardless of casing (CREDITDEBITINDICATOR, creditdebitindicator)
    for (const compactDir of [
      "CREDITDEBITINDICATOR",
      "creditdebitindicator",
      "CreditDebitIndicator",
    ]) {
      const compactCsv = [
        `Date,Description,Amount,${compactDir}`,
        "2026-03-01,Supplier,12,DBIT",
      ].join("\n");
      expect(inspectBankCsv(compactCsv).suggested.amountColumn).toBeUndefined();
      expect(() =>
        readGenericBankCsv(compactCsv, {
          accountName: "Compact Dir",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount",
        }),
      ).toThrow();
    }

    // Unmatched directional column alongside unsigned Value/Amount must withhold automatic signed selection
    const unmatchedDebitValue = [
      "Date,Description,Debit,Value (GBP)",
      "2026-03-01,Supplier,12,12",
    ].join("\n");
    expect(inspectBankCsv(unmatchedDebitValue).suggested.amountColumn).toBeUndefined();

    // Unsupported currency labels regardless of qualifier ordering inside parens/brackets fail closed
    for (const qualUnsupported of [
      "Amount (SOL)",
      "Amount (GBX net)",
      "Amount [net BTC]",
      "Amount (gross CNH)",
    ]) {
      const qualCsv = [`Date,Description,${qualUnsupported}`, "2026-03-01,Supplier,12"].join("\n");
      expect(inspectBankCsv(qualCsv).suggested.currency).toBeUndefined();
      expect(inspectBankCsv(qualCsv).currencyAmbiguous).toBe(true);
      expect(() =>
        readGenericBankCsv(qualCsv, {
          accountName: "Ordered Unsupported",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: qualUnsupported,
        }),
      ).toThrow(/supported currency/);
    }

    // Underscore and camelCase fee-qualified net amount headers withhold gross selection identically
    for (const netHdr of [
      "Net_Amount_After_Fees",
      "NetAmountAfterFees",
      "Net Amount After Fees and VAT",
      "Net Amount After Bank Fees",
      "NetAmountAfterFeesAndTax",
    ]) {
      const feeQualCsv = [
        `Date,Description,Amount (Gross),${netHdr}`,
        "2026-03-01,Supplier,100,97",
      ].join("\n");
      expect(inspectBankCsv(feeQualCsv).suggested.amountColumn).toBeUndefined();
    }

    // A single negative row or -0.00 must NOT bypass unmatched-debit row-level consistency
    const mixedUnmatchedDebit = [
      "Date,Description,Debit,Value (GBP)",
      "2026-03-01,Supplier,12,12",
      "2026-03-02,Other,5,-5",
    ].join("\n");
    expect(inspectBankCsv(mixedUnmatchedDebit).suggested.amountColumn).toBeUndefined();

    // Valid statements with prose or regional tax qualifiers in brackets must remain accepted
    for (const [colHeader, expectedCurrency, colRole] of [
      ["Balance (GBP end of day)", "GBP", "balance"],
      ["Amount (AUD incl GST)", "AUD", "amount"],
      ["Amount (EUR incl BTW)", "EUR", "amount"],
      ["Amount (EUR incl TVA)", "EUR", "amount"],
    ] as const) {
      const validQualCsv =
        colRole === "balance"
          ? [`Date,Description,Amount,${colHeader}`, "2026-03-01,Supplier,-10.00,90.00"].join("\n")
          : [`Date,Description,${colHeader}`, "2026-03-01,Supplier,-10.00"].join("\n");
      expect(inspectBankCsv(validQualCsv).suggested.currency).toBe(expectedCurrency);
      const rows = readGenericBankCsv(validQualCsv, {
        accountName: "Valid Qualified",
        currency: expectedCurrency,
        delimiter: ",",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: colRole === "balance" ? "Amount" : colHeader,
        ...(colRole === "balance" ? { balanceColumn: colHeader } : {}),
      });
      expect(rows[0]?.amount).toEqual({ currency: expectedCurrency, minorUnits: -1000n });
    }

    // Unmatched Credit alongside unsigned Value (blank or zero credit rows, even with -0.00) must withhold selection
    const unmatchedCreditBlank = [
      "Date,Description,Credit,Value (GBP)",
      "2026-03-01,Customer payment,100,100",
      "2026-03-02,Supplier payment,,25",
    ].join("\n");
    expect(inspectBankCsv(unmatchedCreditBlank).suggested.amountColumn).toBeUndefined();

    const unmatchedCreditZeroNegZero = [
      "Date,Description,Credit,Value (GBP)",
      "2026-03-01,Customer payment,100,100",
      "2026-03-02,Supplier payment,0,25",
      "2026-03-03,Zero,0,-0.00",
    ].join("\n");
    expect(inspectBankCsv(unmatchedCreditZeroNegZero).suggested.amountColumn).toBeUndefined();

    // Conversion amounts ("Amount After FX Conversion (GBP)") remain excluded, and "Net Amt After Fees" competes with Gross
    const fxConvertedCsv = [
      "Date,Description,Original Amount (EUR),Amount After FX Conversion (GBP)",
      "2026-03-01,Supplier,100,84",
    ].join("\n");
    expect(inspectBankCsv(fxConvertedCsv).suggested.amountColumn).toBeUndefined();

    const netAmtAfterFeesCsv = [
      "Date,Description,Amount (Gross),Net Amt After Fees",
      "2026-03-01,Supplier,100,97",
    ].join("\n");
    expect(inspectBankCsv(netAmtAfterFeesCsv).suggested.amountColumn).toBeUndefined();

    // Lowercase and mixed-case qualified unsupported currencies inside parens/brackets must still fail closed
    for (const lowerUnsupported of [
      "Amount (gbx net)",
      "Amount (Gbx net)",
      "Amount [net btc]",
      "Amount (gross cnh)",
      "Amount (sol net)",
    ]) {
      const lowerCsv = [`Date,Description,${lowerUnsupported}`, "2026-03-01,Supplier,100"].join(
        "\n",
      );
      expect(inspectBankCsv(lowerCsv).suggested.currency).toBeUndefined();
      expect(inspectBankCsv(lowerCsv).currencyAmbiguous).toBe(true);
      expect(() =>
        readGenericBankCsv(lowerCsv, {
          accountName: "Lower Unsupported",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: lowerUnsupported,
        }),
      ).toThrow(/supported currency/);
    }

    // Descriptive fee/tax modifier clauses (including FX/exchange/conversion/account fee names)
    // must still compete with Gross and withhold auto-selection
    for (const netHdr of [
      "Net Amount After Processing Fees (GBP)",
      "Net Amount After Transaction Fees",
      "Net Amount After Platform Fees",
      "Net Amount After Fees (in GBP)",
      "Net Amt After Service Charges",
      "Net Amount After FX Fees (GBP)",
      "Net Amount After Exchange Fees (GBP)",
      "Net Amount After Currency Conversion Fees (GBP)",
      "Net Amount After Account Fees (GBP)",
      "Net Amount After Account Maintenance Fees",
      "Net Amount After Credit Card Fees (GBP)",
      "Net Amount After Debit Card Fees (GBP)",
      "Net Amount After Debit/Credit Card Fees (GBP)",
      "Net Amount After Debit / Credit Card Fees (GBP)",
      "Net Amount After Debit/Credit (Card) Fees (GBP)",
      "Net Amount After Debit/Credit (Card Type) Fees (GBP)",
      "Net Amount After Debit/Credit (Card (Visa) Type) Fees (GBP)",
      "Net Amount After Debit/Credit (Card [product] Type) Fees (GBP)",
      "Net Amount After Debit/Credit (including VAT) Fees (GBP)",
      "Net Amount After Debit/Credit (Card) (including VAT) Fees (GBP)",
      "Net Amount After Service Charges and Debit/Credit Card Fees (GBP)",
      "Net Amount After Service Charges & Debit/Credit Card Fees (GBP)",
      "Net Amount After Tax and Cash-In/Out Fees (GBP)",
      "Net Amount After Debit/Credit Fees (GBP)",
      "Net Amount After Debit/Credit Processing Fees (GBP)",
      "Net Amount After Debit/Credit Local Processing Fees (GBP)",
      "Net Amount After Debit/Credit In-Person Processing Fees (GBP)",
      "Net Amount After Debit/Credit In Person Fees (GBP)",
      "Net Amount After Debit/Credit In-Store Fees (GBP)",
      "Net Amount After Debit/Credit Cash-In Fees (GBP)",
      "Net Amount After Debit/Credit Cash In Fees (GBP)",
      "Net Amount After Cash-In/Out Fees (GBP)",
      "Net Amount After Cash-Out Fees (GBP)",
      "Net Amount After Fees Paid Out (GBP)",
      "Net Amount After Discount (GBP)",
      "Net Amount After Interest (GBP)",
      "Net Amount After Rebates (GBP)",
    ]) {
      const descFeeCsv = [
        `Date,Description,Amount (Gross) (GBP),${netHdr}`,
        "2026-03-01,Customer payment,100,97",
      ].join("\n");
      expect(inspectBankCsv(descFeeCsv).suggested.amountColumn).toBeUndefined();
      // Manual selection of either the net or gross column must succeed authoritatively
      expect(
        readGenericBankCsv(descFeeCsv, {
          accountName: "Manual Net",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: netHdr,
        })[0]?.amount,
      ).toEqual({ currency: "GBP", minorUnits: 9700n });
      expect(
        readGenericBankCsv(descFeeCsv, {
          accountName: "Manual Gross",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount (Gross) (GBP)",
        })[0]?.amount,
      ).toEqual({ currency: "GBP", minorUnits: 10000n });

      // Standalone file with only this fee-qualified net column must auto-detect and parse cleanly
      const standaloneNetCsv = [
        `Date,Description,${netHdr}`,
        "2026-03-01,Customer payment,97",
      ].join("\n");
      expect(inspectBankCsv(standaloneNetCsv).suggested).toMatchObject({
        amountMode: "signed",
        amountColumn: netHdr,
      });
    }

    // Pure FX conversion/translation/revaluation headers with destination currency prepositions remain excluded
    for (const convHdr of [
      "Amount After FX Conversion to GBP",
      "Amount After FX Conversion to £",
      "Amount After Currency Translation to £",
      "Amount After Currency Revaluation to £",
    ]) {
      const fxToGbpCsv = [
        `Date,Description,Original Amount (EUR),${convHdr}`,
        "2026-03-01,Purchase,-100,-84",
      ].join("\n");
      expect(inspectBankCsv(fxToGbpCsv).suggested.amountColumn).toBeUndefined();
    }

    // Genuine direction-indicator suffixes (bare, qualified, or following fee-modifier pairs) must block both split and signed contradictions
    for (const dirHdr of [
      "Amount After Fees Sign",
      "Amount After Fees D/C",
      "Amount After Fees D/C (in GBP)",
      "Amount After Fees D/C (ex VAT)",
      "Amount After Fees D/C (VAT inclusive)",
      "Amount After Fees D/C Code (VAT excluded)",
      "Amount After Fees D/C (net of tax)",
      "Amount After Fees D/C VAT inclusive",
      "Amount After Fees D/C Code",
      "Amount After Fees D/C Type",
      "Amount After Fees Flag",
      "Amount After Fees DR/CR",
      "Amount After Fees Debit/Credit",
      "Amount After Fees In/Out",
      "Amount After Debit/Credit Fees D/C",
      "Amount After Debit/Credit Fees D/C (in GBP)",
      "Amount After Debit/Credit Fees D/C (VAT incl.)",
      "Amount After Debit/Credit Fees Sign",
      "Amount After Settlement D/C (VAT inclusive)",
      "Amount After Settlement D/C (GBP) VAT 20%",
      "Amount After Settlement D/C (in GBP) VAT inc.",
      "Amount After Settlement D/C (in Sterling) VAT paid",
      "Amount After Settlement D/C (Code) VAT paid",
      "Amount After Settlement D/C (Type) VAT paid",
      "Amount After Settlement D/C (Status) VAT paid",
      "Amount After Settlement D/C (Column) VAT paid",
      "Amount After Settlement D/C (Card Type) VAT paid",
      "Amount After Settlement D/C (including VAT) VAT paid",
      "Amount After Settlement Debit/Credit (Code) Fees",
      "Amount After Settlement Debit/Credit (Type) Fees",
      "Amount After Settlement Debit/Credit (Status) Fees",
      "Amount After Settlement Debit/Credit (Column) Fees",
      "Amount After Settlement Debit/Credit (Code) (Card) Fees",
      "Amount After Settlement Debit/Credit (Card) (Code) Fees",
      "Amount After Settlement Debit/Credit (Type) (Card) Fees",
      "Amount After Settlement Debit/Credit (Card) (Type) Fees",
      "Amount After Settlement Debit/Credit (Status) (including VAT) Fees",
      "Amount After Settlement Debit/Credit (Column) (Card) Fees",
      "Amount After Settlement Debit/Credit VAT paid",
      "Amount After Settlement Debit/Credit (Card) VAT paid",
      "Amount After Settlement D/C in Sterling VAT paid",
      "Amount After Settlement D/C in £ VAT inclusive",
      "Amount After Settlement D/C in € VAT inclusive",
      "Amount After Settlement D/C in US$ VAT inclusive",
      "Amount After Settlement D/C in local currency VAT inclusive",
      "Amount After Settlement D/C \u2014 VAT inclusive",
      "Amount After Settlement D/C • VAT inclusive",
      "Amount After Settlement D/C / VAT inclusive",
    ]) {
      for (const dirCell of ["D", "1", ""]) {
        const splitAfterFeesDir = [
          `Date,Description,Debit (GBP),Credit (GBP),${dirHdr}`,
          `2026-03-01,Purchase,0,12,${dirCell}`,
        ].join("\n");
        if (dirCell !== "") {
          expect(inspectBankCsv(splitAfterFeesDir).suggested.debitColumn).toBeUndefined();
          expect(() =>
            readGenericBankCsv(splitAfterFeesDir, {
              accountName: "Split After Fees Dir",
              currency: "GBP",
              delimiter: ",",
              numberFormat: "dot",
              dateColumn: "Date",
              dateFormat: "iso",
              descriptionColumn: "Description",
              amountMode: "split",
              debitColumn: "Debit (GBP)",
              creditColumn: "Credit (GBP)",
            }),
          ).toThrow();
        }

        const signedAfterFeesDir = [
          `Date,Description,Amount (GBP),${dirHdr}`,
          `2026-03-01,Purchase,12,${dirCell}`,
        ].join("\n");
        expect(inspectBankCsv(signedAfterFeesDir).suggested.amountColumn).toBeUndefined();
        expect(() =>
          readGenericBankCsv(signedAfterFeesDir, {
            accountName: "Signed After Fees Dir",
            currency: "GBP",
            delimiter: ",",
            numberFormat: "dot",
            dateColumn: "Date",
            dateFormat: "iso",
            descriptionColumn: "Description",
            amountMode: "signed",
            amountColumn: "Amount (GBP)",
          }),
        ).toThrow();
      }
    }

    // Cell-level safety net must catch direction tokens even under a fee-qualified header (and even
    // when another row contains malformed numeric text like "1.2.3" or a valid number like "1.00"),
    // while allowing unused monetary columns with placeholder "-" alongside formatted money.
    for (const extraRowCell of [null, "1.2.3", "1 2", "1.00"] as const) {
      for (const token of ["D", "DBIT"]) {
        const signedLines = [
          "Date,Description,Amount (GBP),Net Amount After Debit/Credit (Card) Fees (GBP)",
          `2026-03-01,Purchase,12,${token}`,
        ];
        if (extraRowCell !== null) {
          signedLines.push(`2026-03-02,Other,13,${extraRowCell}`);
        }
        const signedFallbackCsv = signedLines.join("\n");
        expect(() =>
          readGenericBankCsv(signedFallbackCsv, {
            accountName: "Fallback Signed",
            currency: "GBP",
            delimiter: ",",
            numberFormat: "dot",
            dateColumn: "Date",
            dateFormat: "iso",
            descriptionColumn: "Description",
            amountMode: "signed",
            amountColumn: "Amount (GBP)",
          }),
        ).toThrow();

        const splitLines = [
          "Date,Description,Debit (GBP),Credit (GBP),Net Amount After Debit/Credit (Card) Fees (GBP)",
          `2026-03-01,Purchase,0,12,${token}`,
        ];
        if (extraRowCell !== null) {
          splitLines.push(`2026-03-02,Other,0,13,${extraRowCell}`);
        }
        const splitFallbackCsv = splitLines.join("\n");
        expect(inspectBankCsv(splitFallbackCsv).suggested.debitColumn).toBeUndefined();
        expect(() =>
          readGenericBankCsv(splitFallbackCsv, {
            accountName: "Fallback Split",
            currency: "GBP",
            delimiter: ",",
            numberFormat: "dot",
            dateColumn: "Date",
            dateFormat: "iso",
            descriptionColumn: "Description",
            amountMode: "split",
            debitColumn: "Debit (GBP)",
            creditColumn: "Credit (GBP)",
          }),
        ).toThrow();
      }
    }

    // Standalone direction-flag headers with flag "1" must never auto-select or parse as money
    // (each guard tested independently, including adjacent parenthesised groups in both orders)
    for (const flagHdr of [
      "Amount After Settlement D/C in Sterling VAT paid",
      "Amount After Settlement D/C (Code) Fees",
      "Amount After Settlement Debit/Credit (Code) Fees",
      "Amount After Settlement Debit/Credit (Type) Fees",
      "Amount After Settlement Debit/Credit (Status) Fees",
      "Amount After Settlement Debit/Credit (Column) Fees",
      "Amount After Settlement Debit/Credit (Code) (Card) Fees",
      "Amount After Settlement Debit/Credit (Card) (Code) Fees",
      "Amount After Settlement Debit/Credit (Code) (including VAT) Fees",
      "Amount After Settlement Debit/Credit VAT paid",
      "Amount After Settlement Debit/Credit (Card) VAT paid",
    ]) {
      const flagCsv = [`Date,Description,${flagHdr}`, "2026-03-01,Purchase,1"].join("\n");
      expect(inspectBankCsv(flagCsv).suggested.amountColumn).toBeUndefined();
      expect(() =>
        readGenericBankCsv(flagCsv, {
          accountName: "Direction Flag",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: flagHdr,
        }),
      ).toThrow();
    }

    for (const moneyCell of ["£1", "£1.00", "£0", "£0.00", "97", "0.00", "(97.00)", "-1"]) {
      const placeholderMoneyCsv = [
        "Date,Description,Amount (GBP),Net Amount After Debit/Credit Fees (GBP)",
        "2026-03-01,Purchase,12,-",
        `2026-03-02,Other,13,${moneyCell}`,
      ].join("\n");
      expect(
        readGenericBankCsv(placeholderMoneyCsv, {
          accountName: "Monetary Placeholder",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount (GBP)",
        }).map((row) => row.amount.minorUnits),
      ).toEqual([1300n, 1200n]);
    }

    // Split "Amount Out (in GBP)" / "Amount In (in GBP)" and symbol/bracket variants must not
    // mistake prepositional currency phrases ("in GBP", "in £", "[in GBP]", "_in_GBP") for In/Out
    for (const [debitHdr, creditHdr, expectedCurrency] of [
      ["Amount Out (in GBP)", "Amount In (in GBP)", "GBP"],
      ["Amount Out (in £)", "Amount In (in £)", "GBP"],
      ["Money Out (in €)", "Money In (in €)", "EUR"],
      ["Amount Out [in GBP]", "Amount In [in GBP]", "GBP"],
      ["Amount_Out_in_GBP", "Amount_In_in_GBP", "GBP"],
    ] as const) {
      const outInCurrencySplitCsv = [
        `Date,Description,${debitHdr},${creditHdr}`,
        "2026-03-01,Supplier,12.50,0",
      ].join("\n");
      expect(inspectBankCsv(outInCurrencySplitCsv).suggested).toMatchObject({
        amountMode: "split",
        debitColumn: debitHdr,
        creditColumn: creditHdr,
        currency: expectedCurrency,
      });
      expect(
        readGenericBankCsv(outInCurrencySplitCsv, {
          accountName: "Out In Currency Split",
          currency: expectedCurrency,
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "split",
          debitColumn: debitHdr,
          creditColumn: creditHdr,
        })[0]?.amount,
      ).toEqual({ currency: expectedCurrency, minorUnits: -1250n });
    }

    // Reversed slash direction pairs ("Out / In GBP", "Amount After Fees Out/In", "Amount After Fees DB/CR")
    // must always be treated as direction indicators and never silently import positive debits
    for (const [dirHdr, dirCell] of [
      ["Out / In GBP", "Out"],
      ["Amount Out / In GBP", "Out"],
      ["Amount After Fees Out/In", "Out"],
      ["Amount After Fees Out/In", "2"],
      ["Amount After Fees DB/CR", "2"],
    ] as const) {
      const reversedDirCsv = [
        `Date,Description,Amount (GBP),${dirHdr}`,
        `2026-03-01,Supplier,25.00,${dirCell}`,
      ].join("\n");
      expect(inspectBankCsv(reversedDirCsv).suggested.amountColumn).toBeUndefined();
      expect(() =>
        readGenericBankCsv(reversedDirCsv, {
          accountName: "Reversed Dir",
          currency: "GBP",
          delimiter: ",",
          numberFormat: "dot",
          dateColumn: "Date",
          dateFormat: "iso",
          descriptionColumn: "Description",
          amountMode: "signed",
          amountColumn: "Amount (GBP)",
        }),
      ).toThrow();
    }

    // Negative zero (-0.00) must NOT satisfy negative-sign evidence alongside a blank D/C column
    const negZeroDirCsv = [
      "Date,Description,Amount (GBP),D/C",
      "2026-03-01,Supplier,25,",
      "2026-03-02,Zero,-0.00,",
    ].join("\n");
    expect(inspectBankCsv(negZeroDirCsv).suggested.amountColumn).toBeUndefined();
    expect(() =>
      readGenericBankCsv(negZeroDirCsv, {
        accountName: "Neg Zero Dir",
        currency: "GBP",
        delimiter: ",",
        numberFormat: "dot",
        dateColumn: "Date",
        dateFormat: "iso",
        descriptionColumn: "Description",
        amountMode: "signed",
        amountColumn: "Amount (GBP)",
      }),
    ).toThrow(/D\/C/);
  });
});
