import { describe, expect, it } from "vitest";
import { type FxRateInput, FxValidationError } from "../fx/index.js";
import {
  type ProfitAndLossEntry,
  type ReportingRate,
  valueCashBalances,
  valueProfitAndLoss,
} from "./index.js";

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

function obs(
  from: FxRateInput["from"],
  to: FxRateInput["to"],
  value: string,
  date = "2026-01-09",
  source = "https://example.test/ecb",
): FxRateInput {
  return { date, from, to, rate: value, source };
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
    expect(result).toMatchObject({
      currency: "GBP",
      income: { currency: "GBP", minorUnits: "18500" },
      expenses: { currency: "GBP", minorUnits: "2900" },
      profit: { currency: "GBP", minorUnits: "15600" },
      missingCount: 0,
    });
    expect(result.entries[0]?.rate).toBeNull();
    expect(result.entries[1]?.rate).toMatchObject({ ...eur, method: "direct" });
    expect(result.entries[2]?.rate).toMatchObject({ ...usd, method: "direct" });
    expect(result.entries[3]?.rate).toBeNull();
  });

  it("triangulates raw EUR observations with exact rational arithmetic and single final rounding", () => {
    // 1 EUR = 1.0801 USD, 1 EUR = 0.83413 GBP
    // Exact rational USD -> GBP = 0.83413 / 1.0801 = 0.7722710860105545...
    // On USD 1,000,000.00 (100000000 minor units):
    //   Exact single-step: 77,227,108.601... -> 77,227,109 (£772,271.09)
    //   Pre-rounded 6-dec 0.772271 would drift by 9p to 77,227,100 (£772,271.00)!
    const ecb = [
      obs("EUR", "USD", "1.0801", "2026-12-04"),
      obs("EUR", "GBP", "0.83413", "2026-12-04"),
      obs("EUR", "JPY", "162.45", "2026-12-04"),
      obs("EUR", "CHF", "0.9312", "2026-12-04"),
    ];
    const gbpResult = valueProfitAndLoss(
      [
        entry("usd-sale", "invoice", "100000000", "USD", "2026-12-06"), // Sunday falls back to Friday 2026-12-04
        entry("chf-exp", "bank-expense", "93120", "CHF", "2026-12-04"), // CHF 931.20 = EUR 1000 = GBP 834.13
        entry("jpy-exp", "personal-expense", "16245", "JPY", "2026-12-04"), // JPY 16,245 = EUR 100 = GBP 83.41
      ],
      "GBP",
      ecb,
      { pivotCurrencies: ["EUR"] },
    );
    expect(gbpResult.missingCount).toBe(0);
    expect(gbpResult.income).toEqual({ currency: "GBP", minorUnits: "77227109" });
    expect(gbpResult.expenses).toEqual({ currency: "GBP", minorUnits: "91754" });
    expect(gbpResult.profit).toEqual({ currency: "GBP", minorUnits: "77135355" });
    expect(gbpResult.entries[0]?.rate).toMatchObject({
      date: "2026-12-04",
      currency: "USD",
      baseCurrency: "GBP",
      baseUnitsPerUnit: "0.772271",
      sourceUrl: "https://example.test/ecb",
      method: "triangulated",
      pivotCurrency: "EUR",
    });
    expect(gbpResult.entries[0]?.rate?.legs).toHaveLength(2);

    // Passing derived inverse or triangulated ReportingRate back as authoritative input must throw
    // rather than silently reusing the display-rounded baseUnitsPerUnit string.
    const derivedTriangulated = gbpResult.entries[0]?.rate;
    if (!derivedTriangulated) throw new Error("Expected triangulated rate");
    expect(() =>
      valueProfitAndLoss([entry("usd-sale", "invoice", "100000000", "USD", "2026-12-06")], "GBP", [
        derivedTriangulated,
      ]),
    ).toThrow(FxValidationError);
    expect(() =>
      valueCashBalances(
        [{ id: "usd", amount: { currency: "USD", minorUnits: "100000000" } }],
        "2026-12-06",
        "GBP",
        [derivedTriangulated],
      ),
    ).toThrow(FxValidationError);

    // Passing the underlying legs preserves exact £772,271.09 with zero rounding drift.
    const replay = valueProfitAndLoss(
      [entry("usd-sale", "invoice", "100000000", "USD", "2026-12-06")],
      "GBP",
      derivedTriangulated.legs ?? [],
      { pivotCurrencies: ["EUR"] },
    );
    expect(replay.income).toEqual({ currency: "GBP", minorUnits: "77227109" });

    // USD -> JPY (2-decimal to 0-decimal) via EUR pivot:
    // USD 108.01 (= EUR 100.00) -> JPY 16,245 exact
    const jpyResult = valueProfitAndLoss(
      [entry("usd-to-jpy", "invoice", "10801", "USD", "2026-12-04")],
      "JPY",
      ecb,
      { pivotCurrencies: ["EUR"] },
    );
    expect(jpyResult.income).toEqual({ currency: "JPY", minorUnits: "16245" });
  });

  it("inverts direct rates accurately and preserves significant digits for small display rates", () => {
    const idrRates = [
      obs("EUR", "GBP", "0.83", "2026-01-09"),
      obs("EUR", "IDR", "17000", "2026-01-09"),
    ];
    // GBP 83.00 -> EUR 100.00 via inverse
    const toEur = valueProfitAndLoss([entry("gbp", "invoice", "8300", "GBP")], "EUR", idrRates);
    expect(toEur.income).toEqual({ currency: "EUR", minorUnits: "10000" });
    expect(toEur.entries[0]?.rate).toMatchObject({
      method: "inverse",
      currency: "GBP",
      baseCurrency: "EUR",
      baseUnitsPerUnit: "1.204819",
    });
    const derivedInverse = toEur.entries[0]?.rate;
    if (!derivedInverse) throw new Error("Expected inverse rate");
    expect(() =>
      valueProfitAndLoss([entry("gbp", "invoice", "8300", "GBP")], "EUR", [derivedInverse]),
    ).toThrow(FxValidationError);
    expect(() =>
      valueCashBalances(
        [{ id: "gbp", amount: { currency: "GBP", minorUnits: "8300" } }],
        "2026-01-09",
        "EUR",
        [derivedInverse],
      ),
    ).toThrow(FxValidationError);

    // IDR 17,000.00 -> GBP 0.83 via EUR pivot; display rate ~0.00004882 (never rounds to "0")
    const idrToGbp = valueProfitAndLoss(
      [entry("idr", "bank-expense", "1700000", "IDR")],
      "GBP",
      idrRates,
      { pivotCurrencies: ["EUR"] },
    );
    expect(idrToGbp.expenses).toEqual({ currency: "GBP", minorUnits: "83" });
    expect(idrToGbp.entries[0]?.rate?.baseUnitsPerUnit).toBe("0.00004882");
  });

  it("withholds only affected subtotals when non-ECB native currencies like KWD lack rates", () => {
    const ecb = [obs("EUR", "GBP", "0.85", "2026-01-09"), obs("EUR", "JPY", "170", "2026-01-09")];
    const result = valueProfitAndLoss(
      [
        entry("jpy-sale", "invoice", "17000", "JPY"), // EUR 100 = GBP 85.00
        entry("kwd-exp", "personal-expense", "1000", "KWD"), // KWD 1.000 -> no ECB rate
      ],
      "GBP",
      ecb,
      { pivotCurrencies: ["EUR"] },
    );
    expect(result.income).toEqual({ currency: "GBP", minorUnits: "8500" });
    expect(result.expenses).toBeNull();
    expect(result.profit).toBeNull();
    expect(result.missingCount).toBe(1);
    expect(result.entries[1]?.converted).toBeNull();
    expect(result.entries[1]?.rate).toBeNull();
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
    expect(result.entries[0]?.rate).toMatchObject({ ...friday, method: "direct" });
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

  it("prefers direct over inverse on the same day and supports disabling inversion", () => {
    const result = valueProfitAndLoss([entry("sale", "invoice", "100", "GBP")], "EUR", [
      rate("0.85"),
      { ...rate("1.2", "GBP"), baseCurrency: "EUR" },
    ]);
    expect(result.income).toEqual({ currency: "EUR", minorUnits: "120" });
    expect(result.entries[0]?.rate?.method).toBe("direct");

    expect(
      valueProfitAndLoss([entry("sale", "invoice", "100", "GBP")], "EUR", [rate("0.85")], {
        allowInverse: false,
      }).missingCount,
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
      FxValidationError,
    );
    expect(() => valueProfitAndLoss([], "GBP", [rate("0.85"), rate("0.86")])).toThrow(
      FxValidationError,
    );
  });

  it.each(["0", "0.00", "-1", "01", "1e-2", "1.", "NaN", "1\n"])(
    "rejects invalid rate %s",
    (value) => {
      expect(() => valueProfitAndLoss([], "GBP", [rate(value)])).toThrow(FxValidationError);
    },
  );

  it.each(["2026-02-30", "2026-01", "2026-13-01", "2026-01-01T12:00:00Z"])(
    "rejects invalid calendar date %s",
    (date) => {
      expect(() =>
        valueProfitAndLoss([entry("bad", "invoice", "100", "GBP", date)], "GBP", []),
      ).toThrow(FxValidationError);
      expect(() => valueProfitAndLoss([], "GBP", [rate("1", "EUR", date)])).toThrow(
        FxValidationError,
      );
      expect(() => valueCashBalances([], date, "GBP", [])).toThrow(FxValidationError);
    },
  );

  it("rejects invalid valuation options even when inputs are empty", () => {
    expect(() => valueProfitAndLoss([], "GBP", [], { maxAgeDays: -1 })).toThrow(FxValidationError);
    expect(() => valueCashBalances([], "2026-01-09", "GBP", [], { maxAgeDays: -1 })).toThrow(
      FxValidationError,
    );
  });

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
  it("values signed closing balances once per wallet at the cutoff using exact arithmetic and per-wallet rounding", () => {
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
    expect(result.entries[1]?.rate).toMatchObject({ ...rate("0.5"), method: "direct" });
  });

  it("scales minor units accurately when converting across currencies with different decimal places (JPY/KWD/GBP)", () => {
    // JPY 1000 (0 decimals) at 0.005 GBP/JPY = GBP 5.00 (500 minor units)
    // KWD 1.000 (3 decimals) at 2.5 GBP/KWD = GBP 2.50 (250 minor units)
    const toGbp = valueProfitAndLoss(
      [entry("tokyo", "bank-expense", "1000", "JPY"), entry("kuwait", "invoice", "1000", "KWD")],
      "GBP",
      [
        obs("JPY", "GBP", "0.005", "2026-01-09", "https://example.test/jpy"),
        obs("KWD", "GBP", "2.5", "2026-01-09", "https://example.test/kwd"),
      ],
    );
    expect(toGbp.expenses).toEqual({ currency: "GBP", minorUnits: "500" });
    expect(toGbp.income).toEqual({ currency: "GBP", minorUnits: "250" });
    expect(toGbp.profit).toEqual({ currency: "GBP", minorUnits: "-250" });

    // GBP 5.00 (500 minor units) via EUR pivot to JPY (0 decimals):
    // 1 EUR = 0.80 GBP, 1 EUR = 160 JPY -> 1 GBP = 200 JPY -> GBP 5.00 = JPY 1000
    const toJpy = valueCashBalances(
      [{ id: "gbp", amount: { currency: "GBP", minorUnits: "500" } }],
      "2026-01-11",
      "JPY",
      [obs("EUR", "GBP", "0.80", "2026-01-10"), obs("EUR", "JPY", "160", "2026-01-10")],
      { pivotCurrencies: ["EUR"] },
    );
    expect(toJpy.total).toEqual({ currency: "JPY", minorUnits: "1000" });
    expect(toJpy.entries[0]?.rate).toMatchObject({
      method: "triangulated",
      pivotCurrency: "EUR",
      baseUnitsPerUnit: "200",
    });
  });
});
