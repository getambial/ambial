import { describe, expect, it } from "vitest";
import type { UkVatReturnView } from "@/lib/vat";
import { vatReturnCsv } from "./vat-return";

function baseReport(overrides: Partial<UkVatReturnView> = {}): UkVatReturnView {
  return {
    period: { from: "2026-04-01", to: "2026-06-30" },
    countryCode: "GB",
    vatRegistered: true,
    vatEffectiveFrom: "2026-01-01",
    boxes: {
      box1VatDueSales: { currency: "GBP", minorUnits: "20000" },
      box2VatDueAcquisitions: { currency: "GBP", minorUnits: "0" },
      box3TotalVatDue: { currency: "GBP", minorUnits: "20000" },
      box4VatReclaimedCurrPeriod: { currency: "GBP", minorUnits: "5000" },
      box5NetVatDue: { currency: "GBP", minorUnits: "15000" },
      box6TotalValueSalesExVat: "1000",
      box7TotalValuePurchasesExVat: "250",
      box8TotalValueGoodsSuppliedExVat: "0",
      box9TotalAcquisitionsExVat: "0",
    },
    netVatSigned: { currency: "GBP", minorUnits: "15000" },
    direction: "payable",
    exactNetTotals: {
      box6SalesNet: { currency: "GBP", minorUnits: "100000" },
      box7PurchasesNet: { currency: "GBP", minorUnits: "25000" },
      box8EuNiGoodsSuppliedNet: { currency: "GBP", minorUnits: "0" },
      box9EuNiAcquisitionsNet: { currency: "GBP", minorUnits: "0" },
      outsideScopeSalesNet: { currency: "GBP", minorUnits: "0" },
      outsideScopePurchasesNet: { currency: "GBP", minorUnits: "0" },
      nonRecoverableInputVat: { currency: "GBP", minorUnits: "0" },
    },
    entries: [],
    unratedItems: [],
    missingFxItems: [],
    pendingReviewCount: 0,
    ...overrides,
  };
}

describe("vatReturnCsv completeness reporting", () => {
  it("marks complete VAT returns cleanly without an excluded items section", () => {
    const csv = vatReturnCsv(baseReport());
    expect(csv).toContain('"Status","Complete"');
    expect(csv).toContain('"Box 5","Net VAT to pay to HMRC or reclaim","150.00"');
    expect(csv).not.toContain("INCOMPLETE");
    expect(csv).not.toContain("Excluded items");
  });

  it("marks missing-FX VAT returns as INCOMPLETE, lists excluded items and neutralises spreadsheet formulas", () => {
    const csv = vatReturnCsv(
      baseReport({
        missingFxItems: [
          {
            sourceKind: "invoice",
            id: "inv-kwd",
            label: "=HYPERLINK(1)",
            date: "2026-04-15",
            currency: "KWD",
          },
        ],
        pendingReviewCount: 2,
      }),
    );
    expect(csv).toContain(
      '"Status","INCOMPLETE (1 missing GBP exchange rate; 2 unreviewed transactions) - do not file until resolved"',
    );
    expect(csv).toContain('"Excluded items (missing GBP exchange rate)"');
    expect(csv).toContain('"invoice","\'=HYPERLINK(1)","15 Apr 2026","KWD"');
  });
});
