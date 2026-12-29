// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ShellProvider } from "@/features/shell/shell-context";
import type { UkVatReturnView } from "@/lib/vat";
import { VatReturn, vatReturnCsv } from "./vat-return";

afterEach(cleanup);

const sampleReport: UkVatReturnView = {
  period: { from: "2026-04-01", to: "2026-06-30" },
  countryCode: "GB",
  vatRegistered: true,
  vatEffectiveFrom: "2026-04-01",
  boxes: {
    box1VatDueSales: { currency: "GBP", minorUnits: "22000" },
    box2VatDueAcquisitions: { currency: "GBP", minorUnits: "0" },
    box3TotalVatDue: { currency: "GBP", minorUnits: "22000" },
    box4VatReclaimedCurrPeriod: { currency: "GBP", minorUnits: "5000" },
    box5NetVatDue: { currency: "GBP", minorUnits: "17000" },
    box6TotalValueSalesExVat: "1525",
    box7TotalValuePurchasesExVat: "250",
    box8TotalValueGoodsSuppliedExVat: "0",
    box9TotalAcquisitionsExVat: "0",
  },
  netVatSigned: { currency: "GBP", minorUnits: "17000" },
  direction: "payable",
  exactNetTotals: {
    box6SalesNet: { currency: "GBP", minorUnits: "152550" },
    box7PurchasesNet: { currency: "GBP", minorUnits: "25000" },
    box8EuNiGoodsSuppliedNet: { currency: "GBP", minorUnits: "0" },
    box9EuNiAcquisitionsNet: { currency: "GBP", minorUnits: "0" },
    outsideScopeSalesNet: { currency: "GBP", minorUnits: "0" },
    outsideScopePurchasesNet: { currency: "GBP", minorUnits: "0" },
    nonRecoverableInputVat: { currency: "GBP", minorUnits: "0" },
  },
  entries: [
    {
      id: "inv:1:uk-std-20",
      sourceKind: "invoice",
      sourceId: "inv-1",
      label: "INV-001",
      date: "2026-04-10",
      direction: "sale",
      rateId: "uk-std-20",
      rateName: "Standard rate (20%)",
      treatment: "standard",
      originalCurrency: "GBP",
      netGbp: { currency: "GBP", minorUnits: "100000" },
      vatGbp: { currency: "GBP", minorUnits: "20000" },
      reverseChargeVatGbp: { currency: "GBP", minorUnits: "0" },
    },
    {
      id: "inv:2:uk-oos",
      sourceKind: "invoice",
      sourceId: "inv-2",
      label: "INV-002",
      date: "2026-04-15",
      direction: "sale",
      rateId: "uk-oos",
      rateName: "Outside the scope of UK VAT",
      treatment: "outside-scope",
      originalCurrency: "EUR",
      netGbp: { currency: "GBP", minorUnits: "42550" },
      vatGbp: { currency: "GBP", minorUnits: "0" },
      reverseChargeVatGbp: { currency: "GBP", minorUnits: "0" },
      b2bExportedService: true,
    },
  ],
  unratedItems: [
    {
      sourceKind: "bank-expense",
      id: "tx-9",
      label: "Coffee shop",
      date: "2026-04-18",
      amount: { currency: "GBP", minorUnits: "450" },
    },
  ],
  missingFxItems: [],
  pendingReviewCount: 0,
};

describe("VatReturn", () => {
  it("renders HMRC Boxes 1-9, unrated warning, and audit entries", () => {
    const company = {
      id: "studio",
      name: "Example Ltd",
      businessProfile: { countryCode: "GB" as const, businessType: "limited-company" as const },
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    };
    render(
      <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
        <VatReturn report={sampleReport} />
      </ShellProvider>,
    );

    expect(screen.getByText("Net VAT to pay to HMRC")).toBeTruthy();
    expect(screen.getByText("Box 1")).toBeTruthy();
    expect(screen.getByText("Box 9")).toBeTruthy();
    expect(screen.getByText("£1,525")).toBeTruthy();
    expect(screen.getByText("£250")).toBeTruthy();
    expect(screen.getByText(/1 entry in this period has no VAT rate/i)).toBeTruthy();
    expect(screen.getByText("Coffee shop")).toBeTruthy();
    expect(screen.getByText("Notice 741A export (Box 6)")).toBeTruthy();
  });

  it("exports all 9 HMRC boxes to CSV with exact pence for Boxes 1-5 and whole pounds for Boxes 6-9", () => {
    const csv = vatReturnCsv(sampleReport);
    expect(csv).toContain('"Box 1","VAT due in the period on sales and other outputs","220.00"');
    expect(csv).toContain(
      '"Box 4","VAT reclaimed in the period on purchases and other inputs","50.00"',
    );
    expect(csv).toContain('"Box 5","Net VAT to pay to HMRC or reclaim","170.00"');
    expect(csv).toContain(
      '"Box 6","Total value of sales and all other outputs excluding any VAT (whole pounds)","1525"',
    );
    expect(csv).toContain(
      '"Box 7","Total value of purchases and all other inputs excluding any VAT (whole pounds)","250"',
    );
  });
});
