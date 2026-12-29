import { describe, expect, it } from "vitest";
import { moneyDecimal, parseMoney } from "../money/index.ts";
import {
  FxValidationError,
  convertMoney,
  createFxRateTable,
  realizedFxFromTable,
  realizedFxGainLoss,
  tryConvertMoney,
  unrealizedFxRevaluation,
} from "./index.ts";

function expectFxErrorCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(FxValidationError);
    expect((error as FxValidationError).code).toBe(code);
    return;
  }
  throw new Error(`Expected FxValidationError(${code}) to be thrown`);
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

// ECB-style EUR-anchored daily reference rates
const ecbTable = createFxRateTable([
  { date: "2026-01-10", from: "EUR", to: "GBP", rate: "0.85", source: "ecb" },
  { date: "2026-01-10", from: "EUR", to: "USD", rate: "1.10", source: "ecb" },
  { date: "2026-01-10", from: "EUR", to: "JPY", rate: "160", source: "ecb" },
  { date: "2026-01-10", from: "KWD", to: "GBP", rate: "2.50", source: "ref" },
  { date: "2026-02-15", from: "EUR", to: "GBP", rate: "0.88", source: "ecb" },
  { date: "2026-02-15", from: "EUR", to: "USD", rate: "1.10", source: "ecb" },
  { date: "2026-03-31", from: "EUR", to: "GBP", rate: "0.90", source: "ecb" },
  { date: "2026-03-31", from: "EUR", to: "USD", rate: "1.125", source: "ecb" },
  { date: "2026-03-31", from: "EUR", to: "JPY", rate: "180", source: "ecb" },
]);

describe("FX rate table lookup, inversion, and triangulation", () => {
  it("resolves identity, direct, exact rational inverse, and pivot-triangulated rates with recency priority", () => {
    const id = must(ecbTable.lookup("GBP", "GBP", "2026-01-12"), "identity rate");
    expect(id.method).toBe("identity");
    expect(id.numerator).toBe(1n);
    expect(id.denominator).toBe(1n);
    expect(id.legs).toHaveLength(0);

    // Direct lookup falls back within maxAgeDays (Jan 12 uses Jan 10, age 2)
    const direct = must(ecbTable.lookup("EUR", "GBP", "2026-01-12"), "direct rate");
    expect(direct.method).toBe("direct");
    expect(direct.effectiveDate).toBe("2026-01-10");
    expect(direct.legs).toHaveLength(1);

    // Inverse lookup uses exact rational reciprocal (1 / 0.85 = 100 / 85)
    const inv = must(ecbTable.lookup("GBP", "EUR", "2026-01-10"), "inverse rate");
    expect(inv.method).toBe("inverse");
    expect(inv.numerator).toBe(100n);
    expect(inv.denominator).toBe(85n);

    // Disabled inverse returns null when only EUR->GBP is stored
    expect(ecbTable.lookup("GBP", "EUR", "2026-01-10", { allowInverse: false })).toBeNull();

    // Triangulation: USD -> GBP via EUR on 2026-03-31: (1/1.125) * 0.90 = 0.80 EXACT!
    const tri = must(
      ecbTable.lookup("USD", "GBP", "2026-03-31", { pivotCurrencies: ["EUR"] }),
      "triangulated USD->GBP",
    );
    expect(tri.method).toBe("triangulated");
    expect(tri.pivotCurrency).toBe("EUR");
    expect(tri.legs).toHaveLength(2);
    const usdConverted = convertMoney(ecbTable, parseMoney("100.00", "USD"), "GBP", "2026-03-31", {
      pivotCurrencies: ["EUR"],
    });
    expect(moneyDecimal(usdConverted.converted)).toBe("80.00");

    // Stale rate (> maxAgeDays) returns null
    expect(ecbTable.lookup("EUR", "GBP", "2026-01-18", { maxAgeDays: 7 })).toBeNull();
    expect(ecbTable.lookup("EUR", "GBP", "2026-01-17", { maxAgeDays: 7 })?.effectiveDate).toBe(
      "2026-01-10",
    );
  });

  it("rejects duplicate observations, same-currency rates, non-positive rates, and invalid dates", () => {
    expectFxErrorCode(
      () => createFxRateTable([{ date: "2026-01-10", from: "GBP", to: "GBP", rate: "1" }]),
      "same-currency-rate",
    );
    expectFxErrorCode(
      () => createFxRateTable([{ date: "2026-01-10", from: "EUR", to: "GBP", rate: "0" }]),
      "invalid-rate",
    );
    expectFxErrorCode(
      () => createFxRateTable([{ date: "2026-01-10", from: "EUR", to: "GBP", rate: "-0.85" }]),
      "invalid-rate",
    );
    expectFxErrorCode(
      () => createFxRateTable([{ date: "2026-02-29", from: "EUR", to: "GBP", rate: "0.85" }]),
      "invalid-date",
    );
    expectFxErrorCode(
      () =>
        createFxRateTable([
          { date: "2026-01-10", from: "EUR", to: "GBP", rate: "0.85" },
          { date: "2026-01-10", from: "EUR", to: "GBP", rate: "0.85" },
        ]),
      "duplicate-rate",
    );
    expectFxErrorCode(
      () => ecbTable.lookup("EUR", "GBP", "2026-01-10", { maxAgeDays: -1 }),
      "invalid-max-age",
    );
  });
});

describe("convertMoney and tryConvertMoney", () => {
  it("scales accurately across 0-, 2-, and 3-decimal ISO 4217 currencies and large bigints", () => {
    // 0-decimal JPY -> 2-decimal GBP via EUR on 2026-03-31: 180 JPY = 1 EUR = 0.90 GBP -> 1000 JPY = £5.00
    const jpyToGbp = convertMoney(ecbTable, parseMoney("1000", "JPY"), "GBP", "2026-03-31", {
      pivotCurrencies: ["EUR"],
    });
    expect(moneyDecimal(jpyToGbp.converted)).toBe("5.00");

    // 2-decimal GBP -> 0-decimal JPY via EUR on 2026-03-31: £5.00 = ¥1,000
    const gbpToJpy = convertMoney(ecbTable, parseMoney("5.00", "GBP"), "JPY", "2026-03-31", {
      pivotCurrencies: ["EUR"],
    });
    expect(moneyDecimal(gbpToJpy.converted)).toBe("1000");

    // 3-decimal KWD -> 2-decimal GBP: 1.000 KWD at 2.50 GBP/KWD = £2.50
    const kwdToGbp = convertMoney(ecbTable, parseMoney("1.000", "KWD"), "GBP", "2026-01-10");
    expect(moneyDecimal(kwdToGbp.converted)).toBe("2.50");

    // 2-decimal GBP -> 3-decimal KWD (inverse): £2.50 = 1.000 KWD
    const gbpToKwd = convertMoney(ecbTable, parseMoney("2.50", "GBP"), "KWD", "2026-01-10");
    expect(moneyDecimal(gbpToKwd.converted)).toBe("1.000");

    // High-precision bigint above MAX_SAFE_INTEGER
    const huge = convertMoney(
      ecbTable,
      parseMoney("9007199254740993.00", "EUR"),
      "GBP",
      "2026-01-10",
    );
    expect(moneyDecimal(huge.converted)).toBe("7656119366529844.05");

    // Rounding modes on half-tie: 0.01 EUR at 0.5 GBP/EUR = 0.5p
    const halfTable = createFxRateTable([
      { date: "2026-01-01", from: "EUR", to: "GBP", rate: "0.5" },
    ]);
    expect(
      convertMoney(halfTable, parseMoney("0.01", "EUR"), "GBP", "2026-01-01", {
        rounding: "half-away-from-zero",
      }).converted.minorUnits,
    ).toBe(1n);
    expect(
      convertMoney(halfTable, parseMoney("0.01", "EUR"), "GBP", "2026-01-01", {
        rounding: "half-even",
      }).converted.minorUnits,
    ).toBe(0n);
    expect(
      convertMoney(halfTable, parseMoney("-0.01", "EUR"), "GBP", "2026-01-01", {
        rounding: "floor",
      }).converted.minorUnits,
    ).toBe(-1n);
    expect(
      convertMoney(halfTable, parseMoney("-0.01", "EUR"), "GBP", "2026-01-01", {
        rounding: "ceil",
      }).converted.minorUnits,
    ).toBe(0n);

    // Missing rate returns null in tryConvertMoney and throws missing-rate in convertMoney
    expect(tryConvertMoney(ecbTable, parseMoney("10.00", "AUD"), "GBP", "2026-01-10")).toBeNull();
    expectFxErrorCode(
      () => convertMoney(ecbTable, parseMoney("10.00", "AUD"), "GBP", "2026-01-10"),
      "missing-rate",
    );
    expectFxErrorCode(
      () =>
        convertMoney(ecbTable, parseMoney("10.00", "GBP"), "GBP", "2026-01-10", {
          // @ts-expect-error testing runtime guard
          rounding: "half-up",
        }),
      "invalid-rounding-mode",
    );
  });
});

describe("realized FX gain/loss and period-end unrealized FX revaluation", () => {
  it("computes exact realized FX gain/loss for receivables and payables (including partial settlement)", () => {
    // Receivable: €1,000 booked on Jan 10 at 0.85 (£850), settled on Feb 15 at 0.88 (£880) -> +£30 gain
    const recGain = realizedFxFromTable(ecbTable, {
      position: "receivable",
      amount: parseMoney("1000.00", "EUR"),
      functionalCurrency: "GBP",
      bookingDate: "2026-01-10",
      settlementDate: "2026-02-15",
    });
    expect(moneyDecimal(recGain.booking.converted)).toBe("850.00");
    expect(moneyDecimal(recGain.settlement.converted)).toBe("880.00");
    expect(moneyDecimal(recGain.gainLoss)).toBe("30.00");
    expect(recGain.kind).toBe("gain");

    // Payable: €1,000 supplier bill booked on Jan 10 (£850), paid on Feb 15 (£880) -> -£30 loss
    const payLoss = realizedFxFromTable(ecbTable, {
      position: "payable",
      amount: parseMoney("1000.00", "EUR"),
      functionalCurrency: "GBP",
      bookingDate: "2026-01-10",
      settlementDate: "2026-02-15",
    });
    expect(moneyDecimal(payLoss.gainLoss)).toBe("-30.00");
    expect(payLoss.kind).toBe("loss");

    // Same-day settlement -> zero gain/loss
    const flat = realizedFxGainLoss({
      position: "receivable",
      bookedValue: parseMoney("500.00", "GBP"),
      settledValue: parseMoney("500.00", "GBP"),
    });
    expect(flat.gainLoss.minorUnits).toBe(0n);
    expect(flat.kind).toBe("none");

    expectFxErrorCode(
      () =>
        realizedFxGainLoss({
          position: "receivable",
          bookedValue: parseMoney("500.00", "GBP"),
          settledValue: parseMoney("500.00", "EUR") as never,
        }),
      "currency-mismatch",
    );
  });

  it("revalues open foreign assets, overdrafts, and liabilities at period-end and satisfies the net asset identity", () => {
    const report = unrealizedFxRevaluation(
      ecbTable,
      [
        // EUR bank wallet: €1,000 carried at £850 -> revalued on Mar 31 at 0.90 = £900 -> +£50 gain
        {
          id: "bank-eur",
          side: "asset",
          foreignBalance: parseMoney("1000.00", "EUR"),
          carryingValue: parseMoney("850.00", "GBP"),
        },
        // Overdrawn EUR wallet (negative asset): -€100 carried at -£85 -> revalued at -£90 -> -£5 loss
        {
          id: "overdraft-eur",
          side: "asset",
          foreignBalance: parseMoney("-100.00", "EUR"),
          carryingValue: parseMoney("-85.00", "GBP"),
        },
        // Open EUR supplier bill (liability): €400 carried at £340 -> revalued at £360 -> -£20 loss
        {
          id: "ap-eur",
          side: "liability",
          foreignBalance: parseMoney("400.00", "EUR"),
          carryingValue: parseMoney("340.00", "GBP"),
        },
        // Open JPY receivable (0 decimals, triangulated via EUR): ¥18,000 carried at £110 -> revalued at £90 -> -£20 loss
        {
          id: "ar-jpy",
          side: "asset",
          foreignBalance: parseMoney("18000", "JPY"),
          carryingValue: parseMoney("110.00", "GBP"),
        },
      ],
      {
        asOf: "2026-03-31",
        functionalCurrency: "GBP",
        pivotCurrencies: ["EUR"],
      },
    );

    expect(moneyDecimal(report.assetsCarryingValue)).toBe("875.00"); // 850 - 85 + 110
    expect(moneyDecimal(report.assetsRevaluedValue)).toBe("900.00"); // 900 - 90 + 90
    expect(moneyDecimal(report.liabilitiesCarryingValue)).toBe("340.00");
    expect(moneyDecimal(report.liabilitiesRevaluedValue)).toBe("360.00");
    // Net gain/loss = (+50) + (-5) + (-20) + (-20) = +£5.00
    expect(moneyDecimal(report.totalGainLoss)).toBe("5.00");
    expect(report.kind).toBe("gain");

    // Accounting identity: (assetsRevalued - assetsCarrying) - (liabilitiesRevalued - liabilitiesCarrying) === totalGainLoss
    const assetChange =
      report.assetsRevaluedValue.minorUnits - report.assetsCarryingValue.minorUnits;
    const liabilityChange =
      report.liabilitiesRevaluedValue.minorUnits - report.liabilitiesCarryingValue.minorUnits;
    expect(assetChange - liabilityChange).toBe(report.totalGainLoss.minorUnits);

    expectFxErrorCode(
      () =>
        unrealizedFxRevaluation(
          ecbTable,
          [
            {
              id: "dup",
              side: "asset",
              foreignBalance: parseMoney("100.00", "EUR"),
              carryingValue: parseMoney("85.00", "GBP"),
            },
            {
              id: "dup",
              side: "asset",
              foreignBalance: parseMoney("100.00", "EUR"),
              carryingValue: parseMoney("85.00", "GBP"),
            },
          ],
          { asOf: "2026-03-31", functionalCurrency: "GBP" },
        ),
      "duplicate-position-id",
    );
  });

  it("handles large maxAgeDays in O(log D), direct-over-inverse spreads, same-day triangulation, 0<->3 decimal conversion, negative liabilities, and all error codes", () => {
    // Huge maxAgeDays completes instantly without hanging and never picks future observations
    expect(
      ecbTable.lookup("USD", "GBP", "2026-01-10", { maxAgeDays: Number.MAX_SAFE_INTEGER }),
    ).toBeNull();
    expect(ecbTable.lookup("EUR", "GBP", "2026-01-09", { maxAgeDays: 7 })).toBeNull();
    expect(ecbTable.lookup("EUR", "GBP", "2026-01-11", { maxAgeDays: 0 })).toBeNull();
    expect(ecbTable.lookup("EUR", "GBP", "2026-01-10", { maxAgeDays: 0 })?.method).toBe("direct");

    // Non-reciprocal bid/ask quotes on same day: direct wins over inverse in both directions
    const spreadTable = createFxRateTable([
      { date: "2026-05-01", from: "EUR", to: "GBP", rate: "0.84" },
      { date: "2026-05-01", from: "GBP", to: "EUR", rate: "1.18" },
    ]);
    expect(spreadTable.lookup("EUR", "GBP", "2026-05-01")?.method).toBe("direct");
    expect(spreadTable.lookup("GBP", "EUR", "2026-05-01")?.method).toBe("direct");
    expect(
      moneyDecimal(
        convertMoney(spreadTable, parseMoney("100.00", "EUR"), "GBP", "2026-05-01").converted,
      ),
    ).toBe("84.00");
    expect(
      moneyDecimal(
        convertMoney(spreadTable, parseMoney("100.00", "GBP"), "EUR", "2026-05-01").converted,
      ),
    ).toBe("118.00");

    // Triangulation requires both legs on the same date (falls back to earlier date where both exist)
    const staggered = createFxRateTable([
      { date: "2026-01-01", from: "EUR", to: "GBP", rate: "0.80" },
      { date: "2026-01-01", from: "EUR", to: "USD", rate: "1.00" },
      { date: "2026-01-02", from: "EUR", to: "GBP", rate: "0.90" }, // USD leg missing on Jan 2
    ]);
    const triFallback = must(
      staggered.lookup("USD", "GBP", "2026-01-02", { pivotCurrencies: ["EUR"] }),
      "triangulated fallback",
    );
    expect(triFallback.effectiveDate).toBe("2026-01-01");

    // 0-decimal JPY <-> 3-decimal KWD directly
    const jpyKwd = createFxRateTable([{ date: "2026-01-01", from: "KWD", to: "JPY", rate: "500" }]);
    expect(
      moneyDecimal(convertMoney(jpyKwd, parseMoney("1.000", "KWD"), "JPY", "2026-01-01").converted),
    ).toBe("500");
    expect(
      moneyDecimal(convertMoney(jpyKwd, parseMoney("500", "JPY"), "KWD", "2026-01-01").converted),
    ).toBe("1.000");

    // Negative liability (supplier prepayment/credit) & zero balance with residual carrying value
    const specialReval = unrealizedFxRevaluation(
      ecbTable,
      [
        {
          id: "supplier-credit",
          side: "liability",
          foreignBalance: parseMoney("-100.00", "EUR"),
          carryingValue: parseMoney("-85.00", "GBP"),
        },
        {
          id: "zero-residual",
          side: "asset",
          foreignBalance: parseMoney("0.00", "EUR"),
          carryingValue: parseMoney("12.00", "GBP"),
        },
      ],
      { asOf: "2026-03-31", functionalCurrency: "GBP" },
    );
    // Supplier credit: -€100 revalues from -£85 to -£90 -> liability delta = -£5 -> gain = +£5
    expect(moneyDecimal(must(specialReval.positions[0], "supplier credit").gainLoss)).toBe("5.00");
    // Zero residual asset: revalued 0 - carrying 12 -> -£12 loss
    expect(moneyDecimal(must(specialReval.positions[1], "zero residual").gainLoss)).toBe("-12.00");
    expect(moneyDecimal(specialReval.totalGainLoss)).toBe("-7.00");

    // Empty positions still validates options upfront
    const emptyReval = unrealizedFxRevaluation(ecbTable, [], {
      asOf: "2026-03-31",
      functionalCurrency: "GBP",
    });
    expect(emptyReval.totalGainLoss.minorUnits).toBe(0n);
    expectFxErrorCode(
      () =>
        unrealizedFxRevaluation(ecbTable, [], {
          asOf: "2026-03-31",
          functionalCurrency: "ZZZ" as never,
        }),
      "invalid-currency",
    );
    expectFxErrorCode(
      () =>
        unrealizedFxRevaluation(ecbTable, [], {
          asOf: "2026-03-31",
          functionalCurrency: "GBP",
          maxAgeDays: 1.5,
        }),
      "invalid-max-age",
    );
    expectFxErrorCode(
      () =>
        unrealizedFxRevaluation(ecbTable, [], {
          asOf: "2026-03-31",
          functionalCurrency: "GBP",
          // @ts-expect-error testing runtime guard
          rounding: "bogus",
        }),
      "invalid-rounding-mode",
    );
    expectFxErrorCode(
      () =>
        unrealizedFxRevaluation(
          ecbTable,
          [
            {
              id: "   ",
              side: "asset",
              foreignBalance: parseMoney("10.00", "EUR"),
              carryingValue: parseMoney("8.50", "GBP"),
            },
          ],
          { asOf: "2026-03-31", functionalCurrency: "GBP" },
        ),
      "empty-position-id",
    );
    expectFxErrorCode(
      () =>
        unrealizedFxRevaluation(
          ecbTable,
          [
            {
              id: "bad-side",
              // @ts-expect-error testing runtime guard
              side: "equity",
              foreignBalance: parseMoney("10.00", "EUR"),
              carryingValue: parseMoney("8.50", "GBP"),
            },
          ],
          { asOf: "2026-03-31", functionalCurrency: "GBP" },
        ),
      "invalid-position",
    );
    expectFxErrorCode(
      () =>
        unrealizedFxRevaluation(
          ecbTable,
          [
            {
              id: "bad-cur",
              side: "asset",
              foreignBalance: parseMoney("10.00", "EUR"),
              carryingValue: parseMoney("8.50", "EUR") as never,
            },
          ],
          { asOf: "2026-03-31", functionalCurrency: "GBP" },
        ),
      "currency-mismatch",
    );
  });
});
