import { parseMoney, type Currency } from "@ambial/core/money";
import { expect, it } from "vitest";
import { formatMoney } from "./format-money";

it.each<[string, Currency, string]>([
  ["-0.01", "GBP", "−£0.01 GBP"],
  ["0", "USD", "$0.00 USD"],
  ["0", "JPY", "¥0 JPY"],
  ["1500", "JPY", "¥1,500 JPY"],
  ["12.345", "KWD", "KWD\u00a012.345 KWD"],
  ["9007199254740993.99", "EUR", "€9,007,199,254,740,993.99 EUR"],
])("displays %s in %s exactly", (decimal, currency, expected) => {
  expect(formatMoney(parseMoney(decimal, currency))).toBe(expected);
});
