import { describe, expect, it } from "vitest";
import { eligibleBankTreatments, isIncomingCreditMovement } from "./statement-treatment";

const gbp = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });

function row(
  type: string,
  minorUnits: string,
  overrides: Partial<Parameters<typeof eligibleBankTreatments>[1]> = {},
) {
  const amount = gbp(minorUnits);
  return {
    type,
    amount,
    paymentAmount: amount,
    originalAmount: amount,
    fee: gbp("0"),
    exchangeRate: null,
    ...overrides,
  };
}

describe("eligibleBankTreatments", () => {
  it("classifies fee-free Revolut incoming and outgoing movements accurately", () => {
    expect(eligibleBankTreatments("revolut", row("CARD_REFUND", "2500"))).toEqual([
      "expense-refund",
      "other-income",
    ]);
    expect(eligibleBankTreatments("revolut", row("TOPUP", "10000"))).toEqual([
      "other-income",
      "expense-refund",
      "owner-capital",
    ]);
    expect(eligibleBankTreatments("revolut", row("TRANSFER", "-50000"))).toEqual([
      "dividend",
      "owner-drawings",
      "tax-payment",
    ]);
    expect(eligibleBankTreatments("revolut", row("CARD_PAYMENT", "-12000"))).toEqual([
      "owner-drawings",
      "tax-payment",
    ]);
    expect(isIncomingCreditMovement("revolut", row("CARD_REFUND", "2500"))).toBe(true);
    expect(isIncomingCreditMovement("revolut", row("TRANSFER", "-50000"))).toBe(false);
  });

  it("rejects Revolut rows with FX rates, fees, exchanges or zero movement so Balance Sheet stays consistent", () => {
    expect(eligibleBankTreatments("revolut", row("EXCHANGE", "10000"))).toEqual([]);
    expect(eligibleBankTreatments("revolut", row("TOPUP", "0"))).toEqual([]);
    expect(eligibleBankTreatments("revolut", row("TOPUP", "10000", { fee: gbp("-50") }))).toEqual(
      [],
    );
    expect(
      eligibleBankTreatments("revolut", row("CARD_PAYMENT", "-1000", { exchangeRate: "1.18" })),
    ).toEqual([]);
    expect(
      eligibleBankTreatments(
        "revolut",
        row("CARD_REFUND", "1000", { originalAmount: { currency: "USD", minorUnits: "1200" } }),
      ),
    ).toEqual([]);
  });

  it("supports generic csv provider CREDIT and DEBIT rows", () => {
    expect(eligibleBankTreatments("csv", row("CREDIT", "5000"))).toEqual([
      "other-income",
      "expense-refund",
      "owner-capital",
    ]);
    expect(eligibleBankTreatments("csv", row("DEBIT", "-5000"))).toEqual([
      "dividend",
      "owner-drawings",
      "tax-payment",
    ]);
    expect(eligibleBankTreatments("csv", row("ZERO", "0"))).toEqual([]);
    expect(eligibleBankTreatments("unknown", row("CREDIT", "5000"))).toEqual([]);
  });
});
