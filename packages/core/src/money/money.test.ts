import { describe, expect, it } from "vitest";
import {
  absMoney,
  addMoney,
  allocateMoney,
  compareMoney,
  createMoney,
  currencies,
  currencyDecimals,
  currencySymbols,
  deserializeMoney,
  isCurrency,
  isNegativeMoney,
  isPositiveMoney,
  isZeroMoney,
  moneyDecimal,
  multiplyMoney,
  negateMoney,
  parseMoney,
  serializeMoney,
  subtractMoney,
  zeroMoney,
} from "./index.js";

describe("money", () => {
  it.each(["GBP", "EUR", "USD", "CAD", "CHF", "JPY", "KWD"] as const)(
    "supports signed minor units in %s",
    (currency) => {
      expect(createMoney(-12345n, currency)).toEqual({ currency, minorUnits: -12345n });
      expect(Object.isFrozen(createMoney(0n, currency))).toBe(true);
      expect(isCurrency(currency)).toBe(true);
      expect(currencySymbols[currency].length).toBeGreaterThan(0);
    },
  );

  it("exposes ISO 4217 currency decimals for 0, 2, and 3 decimal currencies", () => {
    expect(currencies.length).toBeGreaterThan(40);
    expect(currencyDecimals("JPY")).toBe(0);
    expect(currencyDecimals("KRW")).toBe(0);
    expect(currencyDecimals("GBP")).toBe(2);
    expect(currencyDecimals("CAD")).toBe(2);
    expect(currencyDecimals("KWD")).toBe(3);
    expect(currencyDecimals("BHD")).toBe(3);
    // @ts-expect-error testing runtime prototype/invalid currency guard
    expect(() => currencyDecimals("toString")).toThrow(TypeError);
    // @ts-expect-error testing runtime invalid currency guard
    expect(() => currencyDecimals("ZZZ")).toThrow(TypeError);
  });

  it.each([
    ["0", 0n],
    ["-0.00", 0n],
    ["12", 1200n],
    ["12.3", 1230n],
    ["12.34", 1234n],
    ["-0.01", -1n],
    ["-12.34", -1234n],
    ["9007199254740993.99", 900719925474099399n],
  ])("parses %s exactly in GBP", (decimal, expected) => {
    expect(parseMoney(decimal, "GBP").minorUnits).toBe(expected);
  });

  it("parses and formats zero-decimal (JPY) and three-decimal (KWD) currencies exactly", () => {
    const yen = parseMoney("1500", "JPY");
    expect(yen.minorUnits).toBe(1500n);
    expect(moneyDecimal(yen)).toBe("1500");
    expect(moneyDecimal(parseMoney("-42", "JPY"))).toBe("-42");
    expect(() => parseMoney("15.5", "JPY")).toThrow(TypeError);

    const dinar = parseMoney("12.345", "KWD");
    expect(dinar.minorUnits).toBe(12345n);
    expect(moneyDecimal(dinar)).toBe("12.345");
    expect(moneyDecimal(parseMoney("12.3", "KWD"))).toBe("12.300");
    expect(() => parseMoney("12.3456", "KWD")).toThrow(TypeError);
  });

  it.each([
    "",
    " ",
    " 1",
    "1 ",
    "1\n",
    "+1",
    ".1",
    "1.",
    "01",
    "-01",
    "1.234",
    "1e2",
    "NaN",
    "1,00",
  ])("rejects invalid decimal %j", (decimal) => {
    expect(() => parseMoney(decimal, "GBP")).toThrow(TypeError);
  });

  it("round-trips JSON without losing precision across ISO currencies", () => {
    const money = parseMoney("-9007199254740993.99", "EUR");
    const serialized = serializeMoney(money);
    expect(serialized).toEqual({ currency: "EUR", minorUnits: "-900719925474099399" });
    expect(deserializeMoney(JSON.parse(JSON.stringify(serialized)))).toEqual(money);

    const cad = parseMoney("42.50", "CAD");
    expect(deserializeMoney(serializeMoney(cad))).toEqual(cad);
  });

  it.each([
    null,
    {},
    { currency: "ZZZ", minorUnits: "100" },
    { currency: "gbp", minorUnits: "100" },
    { currency: "USD", minorUnits: 100 },
    { currency: "USD", minorUnits: "1.00" },
    { currency: "USD", minorUnits: "01" },
    { currency: "USD", minorUnits: "-0" },
    { currency: "USD", minorUnits: "+1" },
    { currency: "USD", minorUnits: "1\n" },
  ])("rejects invalid serialized money %j", (value) => {
    expect(() => deserializeMoney(value)).toThrow(TypeError);
  });

  it("requires bigint inputs even at untyped boundaries", () => {
    // @ts-expect-error Checking the runtime contract for untyped callers.
    expect(() => createMoney(100, "USD")).toThrow(TypeError);
  });

  it("adds, subtracts, negates, takes abs, and compares same-currency amounts", () => {
    const a = parseMoney("200.00", "GBP");
    const b = parseMoney("-100.00", "GBP");
    expect(addMoney(a, b)).toEqual({ currency: "GBP", minorUnits: 10000n });
    expect(addMoney(parseMoney("0.10", "EUR"), parseMoney("0.20", "EUR")).minorUnits).toBe(30n);
    expect(subtractMoney(a, parseMoney("75.25", "GBP")).minorUnits).toBe(12475n);
    expect(negateMoney(a).minorUnits).toBe(-20000n);
    expect(negateMoney(zeroMoney("GBP")).minorUnits).toBe(0n);
    expect(absMoney(b).minorUnits).toBe(10000n);
    expect(isZeroMoney(zeroMoney("GBP"))).toBe(true);
    expect(isPositiveMoney(a)).toBe(true);
    expect(isNegativeMoney(b)).toBe(true);
    expect(compareMoney(b, a)).toBe(-1);
    expect(compareMoney(a, b)).toBe(1);
    expect(compareMoney(a, parseMoney("200", "GBP"))).toBe(0);
  });

  it("refuses to combine or compare unlike currencies", () => {
    const gbp = parseMoney("100.00", "GBP");
    const eur = parseMoney("118.00", "EUR");
    expect(() => addMoney(gbp, eur)).toThrow("Cannot add EUR to GBP without a valuation");
    expect(() => subtractMoney(gbp, eur)).toThrow("Cannot subtract EUR and GBP");
    expect(() => compareMoney(gbp, eur)).toThrow("Cannot compare EUR and GBP");
  });

  it("allocates amounts without losing or creating a single minor unit", () => {
    const thirds = allocateMoney(parseMoney("100.00", "GBP"), [1, 1, 1]);
    expect(thirds.map(moneyDecimal)).toEqual(["33.34", "33.33", "33.33"]);
    const [first, second, third] = thirds;
    if (!first || !second || !third) throw new Error("Expected 3 shares");
    expect(addMoney(first, second, third)).toEqual(parseMoney("100.00", "GBP"));

    const negative = allocateMoney(parseMoney("-10.00", "EUR"), [1, 1, 1]);
    expect(negative.map(moneyDecimal)).toEqual(["-3.34", "-3.33", "-3.33"]);

    const weighted = allocateMoney(parseMoney("0.05", "USD"), [3, 0, 7]);
    expect(weighted.map(moneyDecimal)).toEqual(["0.02", "0.00", "0.03"]);

    expect(() => allocateMoney(parseMoney("10.00", "GBP"), [])).toThrow(RangeError);
    expect(() => allocateMoney(parseMoney("10.00", "GBP"), [0, 0])).toThrow(RangeError);
    expect(() => allocateMoney(parseMoney("10.00", "GBP"), [1, -1])).toThrow(RangeError);
  });

  it("multiplies exact amounts with explicit rounding modes", () => {
    const one = createMoney(1n, "GBP"); // £0.01
    expect(multiplyMoney(one, "2.5", "half-away-from-zero").minorUnits).toBe(3n);
    expect(multiplyMoney(one, "2.5", "half-even").minorUnits).toBe(2n);
    expect(multiplyMoney(createMoney(3n, "GBP"), "0.5", "half-even").minorUnits).toBe(2n);
    expect(multiplyMoney(one, "2.5", "trunc").minorUnits).toBe(2n);
    expect(multiplyMoney(createMoney(-1n, "GBP"), "2.5", "floor").minorUnits).toBe(-3n);
    expect(multiplyMoney(createMoney(-1n, "GBP"), "2.5", "ceil").minorUnits).toBe(-2n);
    expect(multiplyMoney(createMoney(-1n, "GBP"), "2.5", "half-away-from-zero").minorUnits).toBe(
      -3n,
    );
    expect(multiplyMoney(createMoney(-1n, "GBP"), "2.5", "half-even").minorUnits).toBe(-2n);
    expect(multiplyMoney(createMoney(-1n, "GBP"), "2.5", "trunc").minorUnits).toBe(-2n);
    expect(multiplyMoney(parseMoney("100.00", "GBP"), "0.20").minorUnits).toBe(2000n);

    // Negative multipliers, zero normalization, and 0/3-decimal currencies
    expect(multiplyMoney(parseMoney("100.00", "GBP"), "-0.20").minorUnits).toBe(-2000n);
    expect(multiplyMoney(parseMoney("-100.00", "GBP"), "-0.20").minorUnits).toBe(2000n);
    expect(multiplyMoney(parseMoney("-100.00", "GBP"), "0").minorUnits).toBe(0n);
    expect(multiplyMoney(parseMoney("100", "JPY"), "0.105", "half-away-from-zero").minorUnits).toBe(
      11n,
    );
    expect(multiplyMoney(parseMoney("100", "JPY"), "0.105", "half-even").minorUnits).toBe(10n);
    expect(
      multiplyMoney(parseMoney("1.000", "KWD"), "0.1555", "half-away-from-zero").minorUnits,
    ).toBe(156n);

    for (const bad of ["", " ", "NaN", "1e2", "1.", ".5", "+1", "1,5"]) {
      expect(() => multiplyMoney(one, bad)).toThrow(TypeError);
    }

    // Scientific-notation JS numbers work and invalid rounding modes always throw even when remainder is zero
    expect(multiplyMoney(parseMoney("10000000", "VND"), 0.0000001).minorUnits).toBe(1n);
    expect(multiplyMoney(parseMoney("9007199254740993.00", "GBP"), "2").minorUnits).toBe(
      1801439850948198600n,
    );
    const largeSplit = allocateMoney(parseMoney("9007199254740993.01", "GBP"), [1, 1]);
    expect(largeSplit.map(moneyDecimal)).toEqual(["4503599627370496.51", "4503599627370496.50"]);
    expect(() =>
      // @ts-expect-error testing runtime rounding mode validation when remainder === 0n
      multiplyMoney(createMoney(2n, "GBP"), "2.5", "half-up"),
    ).toThrow(/Unsupported rounding mode/);
    expect(() =>
      // @ts-expect-error testing runtime rounding mode validation when remainder !== 0n
      multiplyMoney(createMoney(1n, "GBP"), "2.5", "half-up"),
    ).toThrow(/Unsupported rounding mode/);
  });
});

it.each(["0.00", "-0.01", "12.30", "9007199254740993.99"])(
  "round-trips the exact decimal %s",
  (text) => {
    expect(moneyDecimal(parseMoney(text, "GBP"))).toBe(text);
  },
);
