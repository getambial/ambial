import { parseMoney } from "@ambial/core/money";
import { describe, expect, it } from "vitest";
import { computeExpenseVat, getCountryVatRate, isVatSettings } from "./vat";

describe("web VAT helpers", () => {
  it("extracts tax-inclusive VAT from standard expenses and self-assesses tax-exclusive reverse charge", () => {
    const std = getCountryVatRate("GB", "uk-std-20");
    const rc = getCountryVatRate("GB", "uk-rc-20");
    const oos = getCountryVatRate("GB", "uk-oos");
    if (!std || !rc || !oos) throw new Error("Missing GB rates");

    expect(computeExpenseVat(parseMoney("120.00", "GBP"), std)).toEqual({
      vatRateId: "uk-std-20",
      vatRateCode: "STD20",
      vatRateName: "Standard rate (20%)",
      vatRatePercentage: "20",
      vatTreatment: "standard",
      vatRecoverable: true,
      netMinorUnits: "10000",
      vatMinorUnits: "2000",
      reverseChargeVatMinorUnits: "0",
    });

    // £10.00 gross at 20% -> £8.33 net + £1.67 VAT = £10.00 exact
    const oddGross = computeExpenseVat(parseMoney("10.00", "GBP"), std);
    expect(oddGross).toEqual({
      vatRateId: "uk-std-20",
      vatRateCode: "STD20",
      vatRateName: "Standard rate (20%)",
      vatRatePercentage: "20",
      vatTreatment: "standard",
      vatRecoverable: true,
      netMinorUnits: "833",
      vatMinorUnits: "167",
      reverseChargeVatMinorUnits: "0",
    });
    expect(BigInt(oddGross.netMinorUnits) + BigInt(oddGross.vatMinorUnits)).toBe(1000n);

    // US SaaS £100.00 paid with no UK VAT on card -> £100.00 net, £0 supplier VAT, £20.00 reverse charge
    expect(computeExpenseVat(parseMoney("100.00", "GBP"), rc)).toEqual({
      vatRateId: "uk-rc-20",
      vatRateCode: "RC20",
      vatRateName: "Reverse charge (20%)",
      vatRatePercentage: "20",
      vatTreatment: "reverse-charge",
      vatRecoverable: true,
      netMinorUnits: "10000",
      vatMinorUnits: "0",
      reverseChargeVatMinorUnits: "2000",
    });

    expect(computeExpenseVat(parseMoney("50.00", "GBP"), oos)).toEqual({
      vatRateId: "uk-oos",
      vatRateCode: "OOS",
      vatRateName: "Outside the scope of UK VAT",
      vatRatePercentage: "0",
      vatTreatment: "outside-scope",
      vatRecoverable: false,
      netMinorUnits: "5000",
      vatMinorUnits: "0",
      reverseChargeVatMinorUnits: "0",
    });
  });

  it("rejects inconsistent VatSettings and impossible calendar dates", () => {
    expect(isVatSettings({ registered: false, effectiveFrom: null })).toBe(true);
    expect(isVatSettings({ registered: true, effectiveFrom: null })).toBe(true);
    expect(isVatSettings({ registered: true, effectiveFrom: "2026-04-01" })).toBe(true);
    expect(isVatSettings({ registered: false, effectiveFrom: "2026-04-01" })).toBe(false);
    expect(isVatSettings({ registered: true, effectiveFrom: "2026-02-30" })).toBe(false);
    expect(isVatSettings({ registered: "yes", effectiveFrom: null })).toBe(false);
  });
});
