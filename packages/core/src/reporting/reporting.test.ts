import { expect, it } from "vitest";
import { reportPerformance } from "./index.js";

it("totals sales and expenses once per input row and keeps each wallet currency separate", () => {
  const performance = reportPerformance(
    [
      { currency: "GBP", minorUnits: "3100" },
      { currency: "GBP", minorUnits: "900" },
    ],
    [
      { amount: { currency: "GBP", minorUnits: "1050" } },
      { amount: { currency: "GBP", minorUnits: "1" } },
      { amount: { currency: "EUR", minorUnits: "2000" } },
    ],
    ["GBP", "EUR", "USD"],
  );
  expect(
    performance.map((row) => [
      row.currency,
      row.income.minorUnits,
      row.expenses.minorUnits,
      row.profit.minorUnits,
    ]),
  ).toEqual([
    ["EUR", "0", "2000", "-2000"],
    ["GBP", "4000", "1051", "2949"],
    ["USD", "0", "0", "0"],
  ]);
});
