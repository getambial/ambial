import { describe, expect, it } from "vitest";
import { type ProfitAndLossEntry, type ReportingRate, valueProfitAndLoss } from "./index.js";

function entry(
  id: string,
  kind: ProfitAndLossEntry["kind"],
  minorUnits: string,
  currency: ProfitAndLossEntry["amount"]["currency"] = "EUR",
  date = "2026-01-09",
): ProfitAndLossEntry {
  return { id, kind, date, amount: { currency, minorUnits } };
}

function rate(
  baseUnitsPerUnit: string,
  currency: ReportingRate["currency"] = "EUR",
  date = "2026-01-09",
): ReportingRate {
  return {
    date,
    currency,
    baseCurrency: "GBP",
    baseUnitsPerUnit,
    sourceUrl: "https://example.test/daily-reference-rates",
  };
}

describe("valueProfitAndLoss", () => {
  it("combines invoices and both expense kinds using supplied rates and retains their evidence", () => {
    const eur = rate("0.85");
    const usd = rate("0.8", "USD");
    const entries = [
      entry("gbp-sale", "invoice", "10000", "GBP"),
      entry("eur-sale", "invoice", "10000"),
      entry("bank", "bank-expense", "3000", "USD"),
      entry("personal", "personal-expense", "500", "GBP"),
    ];
    const result = valueProfitAndLoss(entries, "GBP", [eur, usd]);
    expect(result).toEqual({
      currency: "GBP",
      income: { currency: "GBP", minorUnits: "18500" },
      expenses: { currency: "GBP", minorUnits: "2900" },
      profit: { currency: "GBP", minorUnits: "15600" },
      missingCount: 0,
      entries: entries.map((original, index) => ({
        ...original,
        converted: { currency: "GBP", minorUnits: ["10000", "8500", "2400", "500"][index] },
        rate: [null, eur, usd, null][index],
      })),
    });
  });

  it("rounds each entry to the nearest minor unit before summing, with positive and negative ties away from zero", () => {
    const result = valueProfitAndLoss(
      [
        entry("first", "invoice", "1"),
        entry("second", "invoice", "1"),
        entry("credit", "bank-expense", "-1"),
      ],
      "GBP",
      [rate("0.5")],
    );
    expect(result.entries.map((row) => row.converted?.minorUnits)).toEqual(["1", "1", "-1"]);
    expect(result.income?.minorUnits).toBe("2");
    expect(result.expenses?.minorUnits).toBe("-1");
    expect(result.profit?.minorUnits).toBe("3");
  });

  it.each([
    ["0.49", "0", "0"],
    ["0.51", "1", "-1"],
    ["1.5", "2", "-2"],
  ])("rounds signed amounts at rate %s to %s and %s", (value, positive, negative) => {
    const result = valueProfitAndLoss(
      [entry("positive", "invoice", "1"), entry("negative", "bank-expense", "-1")],
      "GBP",
      [rate(value)],
    );
    expect(result.entries.map((row) => row.converted?.minorUnits)).toEqual([positive, negative]);
  });

  it("keeps large amounts and high-precision decimal rates exact without mutating inputs", () => {
    const entries = [entry("large", "invoice", "100000000000000000000")];
    const rates = [rate("0.1234567890123456789")];
    const original = structuredClone({ entries, rates });
    expect(valueProfitAndLoss(entries, "GBP", rates).income?.minorUnits).toBe(
      "12345678901234567890",
    );
    expect({ entries, rates }).toEqual(original);
  });

  it("blocks income and profit for missing invoice rates while retaining known expenses", () => {
    const result = valueProfitAndLoss(
      [
        entry("missing-eur", "invoice", "100"),
        entry("missing-usd", "invoice", "200", "USD"),
        entry("known", "personal-expense", "50", "GBP"),
      ],
      "GBP",
      [],
    );
    expect(result.income).toBeNull();
    expect(result.expenses).toEqual({ currency: "GBP", minorUnits: "50" });
    expect(result.profit).toBeNull();
    expect(result.missingCount).toBe(2);
    expect(
      result.entries.slice(0, 2).every((row) => row.converted === null && row.rate === null),
    ).toBe(true);
  });

  it("blocks expenses and profit for missing expense rates while retaining known income", () => {
    const result = valueProfitAndLoss(
      [entry("sale", "invoice", "100", "GBP"), entry("missing", "bank-expense", "50")],
      "GBP",
      [],
    );
    expect(result.income).toEqual({ currency: "GBP", minorUnits: "100" });
    expect(result.expenses).toBeNull();
    expect(result.profit).toBeNull();
    expect(result.missingCount).toBe(1);
  });

  it("uses the latest observation on or before the entry date regardless of input order", () => {
    const friday = rate("0.85");
    const result = valueProfitAndLoss(
      [entry("sunday", "invoice", "100", "EUR", "2026-01-11")],
      "GBP",
      [rate("0.9", "EUR", "2026-01-12"), rate("0.8", "EUR", "2026-01-08"), friday],
    );
    expect(result.income?.minorUnits).toBe("85");
    expect(result.entries[0]?.rate).toEqual(friday);
  });

  it("accepts seven calendar days of age and treats older or future observations as missing", () => {
    const result = valueProfitAndLoss(
      [
        entry("seven", "invoice", "100", "EUR", "2024-03-07"),
        entry("eight", "invoice", "100", "EUR", "2024-03-08"),
        entry("before", "invoice", "100", "EUR", "2024-02-28"),
      ],
      "GBP",
      [rate("0.85", "EUR", "2024-02-29")],
    );
    expect(result.entries.map((row) => row.converted?.minorUnits ?? null)).toEqual([
      "85",
      null,
      null,
    ]);
    expect(result.entries.map((row) => row.rate?.date ?? null)).toEqual(["2024-02-29", null, null]);
    expect(result.missingCount).toBe(2);
  });

  it("matches the rate direction and supports a target currency other than GBP", () => {
    const result = valueProfitAndLoss([entry("sale", "invoice", "100", "GBP")], "EUR", [
      rate("0.85"),
      { ...rate("1.2", "GBP"), baseCurrency: "EUR" },
    ]);
    expect(result.income).toEqual({ currency: "EUR", minorUnits: "120" });
    expect(
      valueProfitAndLoss([entry("sale", "invoice", "100", "GBP")], "EUR", [rate("0.85")])
        .missingCount,
    ).toBe(1);
  });

  it("returns zero totals for empty input and needs no rate for the target currency", () => {
    expect(valueProfitAndLoss([], "GBP", [])).toEqual({
      currency: "GBP",
      income: { currency: "GBP", minorUnits: "0" },
      expenses: { currency: "GBP", minorUnits: "0" },
      profit: { currency: "GBP", minorUnits: "0" },
      missingCount: 0,
      entries: [],
    });
    expect(
      valueProfitAndLoss([entry("local", "invoice", "100", "GBP")], "GBP", []).entries[0]?.rate,
    ).toBeNull();
  });

  it("rejects duplicate observations even when their values agree", () => {
    expect(() => valueProfitAndLoss([], "GBP", [rate("0.85"), rate("0.85")])).toThrow(
      /unique per date/,
    );
    expect(() => valueProfitAndLoss([], "GBP", [rate("0.85"), rate("0.86")])).toThrow(
      /unique per date/,
    );
  });

  it.each(["0", "0.00", "-1", "01", "1e-2", "1.", "NaN", "1\n"])(
    "rejects invalid rate %s",
    (value) => {
      expect(() => valueProfitAndLoss([], "GBP", [rate(value)])).toThrow(/positive/);
    },
  );

  it.each(["2026-02-30", "2026-01", "2026-13-01", "2026-01-01T12:00:00Z"])(
    "rejects invalid calendar date %s",
    (date) => {
      expect(() =>
        valueProfitAndLoss([entry("bad", "invoice", "100", "GBP", date)], "GBP", []),
      ).toThrow(/calendar date/);
      expect(() => valueProfitAndLoss([], "GBP", [rate("1", "EUR", date)])).toThrow(
        /calendar date/,
      );
    },
  );

  it("rejects unsupported entry kinds from JavaScript consumers", () => {
    const unsupported = {
      ...entry("bad", "invoice", "100"),
      kind: "advance" as ProfitAndLossEntry["kind"],
    };
    expect(() => valueProfitAndLoss([unsupported], "GBP", [])).toThrow(/Unsupported/);
  });

  it("includes other-income in income and nets negative bank-expense refunds", () => {
    const result = valueProfitAndLoss(
      [
        entry("interest", "other-income", "1000", "EUR"),
        entry("expense", "bank-expense", "400", "EUR"),
        entry("refund", "bank-expense", "-100", "EUR"),
      ],
      "GBP",
      [rate("0.85")],
    );
    expect(result.income).toEqual({ currency: "GBP", minorUnits: "850" });
    expect(result.expenses).toEqual({ currency: "GBP", minorUnits: "255" });
    expect(result.profit).toEqual({ currency: "GBP", minorUnits: "595" });
  });
});

describe("valueCashBalances", () => {
  it("values signed closing balances once per wallet at the cutoff using exact arithmetic and per-wallet rounding", async () => {
    const { valueCashBalances } = await import("./index.js");
    const result = valueCashBalances(
      [
        { id: "large", amount: { currency: "GBP", minorUnits: "900719925474099301" } },
        { id: "eur", amount: { currency: "EUR", minorUnits: "1" } },
        { id: "overdraft", amount: { currency: "EUR", minorUnits: "-1" } },
        { id: "other", amount: { currency: "EUR", minorUnits: "1" } },
      ],
      "2026-01-11",
      "GBP",
      [rate("0.5")],
    );
    expect(result.total?.minorUnits).toBe("900719925474099302");
    expect(result.entries.map((entry) => entry.converted?.minorUnits)).toEqual([
      "900719925474099301",
      "1",
      "-1",
      "1",
    ]);
    expect(result.entries[1]?.rate).toEqual(rate("0.5"));
  });

  it("scales minor units accurately when converting across currencies with different decimal places (JPY/KWD/GBP)", async () => {
    const { valueCashBalances } = await import("./index.js");
    // JPY 1000 (0 decimals) at 0.005 GBP/JPY = GBP 5.00 (500 minor units)
    // KWD 1.000 (3 decimals) at 2.5 GBP/KWD = GBP 2.50 (250 minor units)
    const toGbp = valueProfitAndLoss(
      [entry("tokyo", "bank-expense", "1000", "JPY"), entry("kuwait", "invoice", "1000", "KWD")],
      "GBP",
      [
        {
          date: "2026-01-09",
          currency: "JPY",
          baseCurrency: "GBP",
          baseUnitsPerUnit: "0.005",
          sourceUrl: "https://example.test/jpy",
        },
        {
          date: "2026-01-09",
          currency: "KWD",
          baseCurrency: "GBP",
          baseUnitsPerUnit: "2.5",
          sourceUrl: "https://example.test/kwd",
        },
      ],
    );
    expect(toGbp.expenses).toEqual({ currency: "GBP", minorUnits: "500" });
    expect(toGbp.income).toEqual({ currency: "GBP", minorUnits: "250" });
    expect(toGbp.profit).toEqual({ currency: "GBP", minorUnits: "-250" });

    // GBP 5.00 (500 minor units) at 200 JPY/GBP = JPY 1000 (0 decimals)
    const toJpy = valueCashBalances(
      [{ id: "gbp", amount: { currency: "GBP", minorUnits: "500" } }],
      "2026-01-11",
      "JPY",
      [
        {
          date: "2026-01-10",
          currency: "GBP",
          baseCurrency: "JPY",
          baseUnitsPerUnit: "200",
          sourceUrl: "https://example.test/gbp-jpy",
        },
      ],
    );
    expect(toJpy.total).toEqual({ currency: "JPY", minorUnits: "1000" });
  });
});
