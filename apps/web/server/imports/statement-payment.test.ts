import { describe, expect, it } from "vitest";
import { isStatementPayment } from "./statement-payment";

describe("Statement payment eligibility", () => {
  it("accepts positive Revolut top-ups and preserves exact integer amounts", () => {
    expect(isStatementPayment("revolut", "TOPUP", { currency: "GBP", minorUnits: "1" })).toBe(true);
    expect(
      isStatementPayment("revolut", "TOPUP", {
        currency: "EUR",
        minorUnits: "900719925474099301",
      }),
    ).toBe(true);
  });

  it("rejects unknown providers, non-incoming movements, refunds and exchange credits", () => {
    for (const [provider, type, minorUnits] of [
      ["other-bank", "TOPUP", "12345"],
      ["revolut", "TOPUP", "0"],
      ["revolut", "TOPUP", "-12345"],
      ["revolut", "CARD_PAYMENT", "12345"],
      ["revolut", "EXCHANGE", "12345"],
      ["revolut", "FEE", "12345"],
      ["revolut", "REFUND", "12345"],
      ["revolut", "TRANSFER", "12345"],
    ] as const) {
      expect(isStatementPayment(provider, type, { currency: "GBP", minorUnits })).toBe(false);
    }
  });
});
