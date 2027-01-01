import { currencies, currencyDecimals } from "@ambial/core/money";
import { describe, expect, it } from "vitest";
import {
  convertStripeApiMinorUnits,
  parseEnableBankingCurrency,
  parseStarlingCurrency,
  parseStarlingMinorUnits,
  parseStripeCsvDecimal,
  parseStripeCurrency,
  stripeApiDecimals,
} from "./currency-adapter";

describe("verified connector currency adapters", () => {
  it("validates Starling currencies and minor units", () => {
    expect(parseStarlingCurrency("gbp")).toBe("GBP");
    expect(parseStarlingCurrency("EUR")).toBe("EUR");
    expect(parseStarlingCurrency("USD")).toBe("USD");
    expect(parseStarlingCurrency("CHF")).toBeNull();
    expect(parseStarlingCurrency("JPY")).toBeNull();

    expect(parseStarlingMinorUnits("GBP", 12345)).toEqual({ currency: "GBP", minorUnits: 12345n });
    expect(parseStarlingMinorUnits("EUR", -500)).toEqual({ currency: "EUR", minorUnits: -500n });
    expect(parseStarlingMinorUnits("GBP", 12.34)).toBeNull();
    expect(parseStarlingMinorUnits("CHF", 100)).toBeNull();
  });

  it("validates Enable Banking and Stripe currencies across all 49 ISO kernel currencies", () => {
    expect(currencies).toHaveLength(49);
    for (const code of currencies) {
      expect(parseEnableBankingCurrency(code.toLowerCase())).toBe(code);
      expect(parseEnableBankingCurrency(code)).toBe(code);
      expect(parseStripeCurrency(code.toLowerCase())).toBe(code);
      expect(parseStripeCurrency(code)).toBe(code);

      const apiDecimals = stripeApiDecimals(code);
      const isoDecimals = currencyDecimals(code);
      if (code === "ISK") {
        expect(apiDecimals).toBe(2);
        expect(isoDecimals).toBe(0);
        expect(convertStripeApiMinorUnits(10000, code)).toBe(100n);
        expect(convertStripeApiMinorUnits(10050, code)).toBeNull();
      } else {
        expect(apiDecimals).toBe(isoDecimals);
        expect(convertStripeApiMinorUnits(12345, code)).toBe(12345n);
      }

      const decimalStr = isoDecimals === 0 ? "125" : `125.${"0".repeat(isoDecimals)}`;
      const expectedMinor = 125n * 10n ** BigInt(isoDecimals);
      expect(parseStripeCsvDecimal(decimalStr, code)).toEqual({
        currency: code,
        minorUnits: expectedMinor,
      });
    }

    for (const unsupported of ["UGX", "XOF", "ZZZ", ""]) {
      expect(parseEnableBankingCurrency(unsupported)).toBeNull();
      expect(parseStripeCurrency(unsupported)).toBeNull();
    }
  });

  it("scales Stripe API minor units accurately and fails closed on fractional ISK subunits", () => {
    expect(convertStripeApiMinorUnits(100000, "ISK")).toBe(1000n);
    expect(convertStripeApiMinorUnits(-5000, "ISK")).toBe(-50n);
    expect(convertStripeApiMinorUnits(0, "ISK")).toBe(0n);
    expect(convertStripeApiMinorUnits(10050, "ISK")).toBeNull();
    expect(convertStripeApiMinorUnits(-10050, "ISK")).toBeNull();
    expect(convertStripeApiMinorUnits(1, "ISK")).toBeNull();

    expect(convertStripeApiMinorUnits(15000, "JPY")).toBe(15000n);
    expect(convertStripeApiMinorUnits(12345, "KWD")).toBe(12345n);
    expect(convertStripeApiMinorUnits(250000, "HUF")).toBe(250000n);
    expect(convertStripeApiMinorUnits(30000, "TWD")).toBe(30000n);
    expect(convertStripeApiMinorUnits(12.5, "GBP")).toBeNull();
  });

  it("parses Stripe payout CSV decimals losslessly for 0-, 2-, and 3-decimal currencies", () => {
    expect(parseStripeCsvDecimal("100.00", "ISK")).toEqual({ currency: "ISK", minorUnits: 100n });
    expect(parseStripeCsvDecimal("-100.00", "ISK")).toEqual({ currency: "ISK", minorUnits: -100n });
    expect(parseStripeCsvDecimal("100", "ISK")).toEqual({ currency: "ISK", minorUnits: 100n });
    expect(parseStripeCsvDecimal("100.50", "ISK")).toBeNull();

    expect(parseStripeCsvDecimal("500.00", "JPY")).toEqual({ currency: "JPY", minorUnits: 500n });
    expect(parseStripeCsvDecimal("500.25", "JPY")).toBeNull();

    expect(parseStripeCsvDecimal("12.345", "KWD")).toEqual({ currency: "KWD", minorUnits: 12345n });
    expect(parseStripeCsvDecimal("2500.00", "HUF")).toEqual({
      currency: "HUF",
      minorUnits: 250000n,
    });
    expect(parseStripeCsvDecimal("not-a-number", "GBP")).toBeNull();
  });
});
