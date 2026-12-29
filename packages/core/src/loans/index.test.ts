import { expect, it } from "vitest";
import { parseMoney } from "../money/index.ts";
import { previewLoanRepayment } from "./index";

const input = {
  balanceOnDate: parseMoney("100", "GBP"),
  lowestBalanceFromDate: parseMoney("40", "GBP"),
  withdrawal: parseMoney("-40", "GBP"),
};

it("accepts a repayment up to the lowest available balance from its date", () => {
  expect(previewLoanRepayment(input)).toEqual({
    before: { currency: "GBP", minorUnits: "10000" },
    repayment: { currency: "GBP", minorUnits: "4000" },
    after: { currency: "GBP", minorUnits: "6000" },
    eligible: true,
  });
  const result = previewLoanRepayment({ ...input, withdrawal: parseMoney("-40.01", "GBP") });
  expect(result.after.minorUnits).toBe("5999");
  expect(result.eligible).toBe(false);
});

it("requires a debit and balances in the same currency", () => {
  expect(() => previewLoanRepayment({ ...input, withdrawal: parseMoney("40", "GBP") })).toThrow();
  expect(() =>
    previewLoanRepayment({ ...input, lowestBalanceFromDate: parseMoney("100", "EUR") }),
  ).toThrow();
});
