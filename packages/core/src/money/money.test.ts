import { describe, expect, it } from "vitest";
import {
  addMoney,
  createMoney,
  currencies,
  deserializeMoney,
  moneyDecimal,
  parseMoney,
  serializeMoney,
} from "./index.js";

describe("money", () => {
  it.each(currencies)("supports signed minor units in %s", (currency) => {
    expect(createMoney(-12345n, currency)).toEqual({ currency, minorUnits: -12345n });
    expect(Object.isFrozen(createMoney(0n, currency))).toBe(true);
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
  ])("parses %s exactly", (decimal, expected) => {
    expect(parseMoney(decimal, "GBP").minorUnits).toBe(expected);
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

  it("round-trips JSON without losing precision", () => {
    const money = parseMoney("-9007199254740993.99", "EUR");
    const serialized = serializeMoney(money);
    expect(serialized).toEqual({ currency: "EUR", minorUnits: "-900719925474099399" });
    expect(deserializeMoney(JSON.parse(JSON.stringify(serialized)))).toEqual(money);
  });

  it.each([
    null,
    {},
    { currency: "CAD", minorUnits: "100" },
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

  it("adds amounts of one currency exactly", () => {
    const total = addMoney(parseMoney("200.00", "GBP"), parseMoney("-100.00", "GBP"));
    expect(total).toEqual({ currency: "GBP", minorUnits: 10000n });
    expect(addMoney(parseMoney("0.10", "EUR"), parseMoney("0.20", "EUR")).minorUnits).toBe(30n);
    expect(addMoney(parseMoney("118.00", "EUR"))).toEqual({ currency: "EUR", minorUnits: 11800n });
  });

  it("refuses to add unlike currencies", () => {
    expect(() => addMoney(parseMoney("100.00", "GBP"), parseMoney("118.00", "EUR"))).toThrow(
      "Cannot add EUR to GBP without a valuation",
    );
  });
});

it.each(["0.00", "-0.01", "12.30", "9007199254740993.99"])(
  "round-trips the exact decimal %s",
  (text) => {
    expect(moneyDecimal(parseMoney(text, "GBP"))).toBe(text);
  },
);
