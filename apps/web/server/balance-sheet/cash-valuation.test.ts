import { describe, expect, it, vi } from "vitest";
import type { Currency } from "@ambial/core/money";
import type { ReportingRate } from "@ambial/core/reporting";
import { cashValuation } from "./cash-valuation";
import type { BankRow } from "./queries";

function row(
  currency: Currency,
  balance: string,
  date = "2026-11-01",
  account: string = currency,
): BankRow {
  const amount = { currency, minorUnits: balance };
  return {
    id: `${account}-${date}`,
    provider: "revolut",
    account,
    source_file_hash: "synthetic",
    evidence_hash: "synthetic",
    expense: null,
    advance: null,
    repayment: null,
    payment: null,
    evidence: {
      rowNumber: 1,
      account,
      transactionId: `${account}-${date}`,
      type: "TOPUP",
      completedDate: date,
      description: "Synthetic movement",
      reference: "",
      amount,
      paymentAmount: amount,
      originalAmount: amount,
      fee: { currency, minorUnits: "0" },
      balance: amount,
      exchangeRate: null,
    },
  };
}
const rate = (date = "2026-11-27", value = "0.85"): ReportingRate => ({
  date,
  currency: "EUR",
  baseCurrency: "GBP",
  baseUnitsPerUnit: value,
  sourceUrl: "https://example.test/ecb",
});

describe("cash valuation at the balance sheet cutoff", () => {
  it("values latest wallet balances at as-at rates, preserving observed dates and netting overdrafts", async () => {
    const readRates = vi.fn(async () => [rate()]);
    const result = await cashValuation(
      [
        row("GBP", "10000"),
        row("EUR", "10000"),
        row("GBP", "-500", "2026-11-02", "overdrawn"),
        row("GBP", "999999", "2026-12-01"),
      ],
      "2026-11-29",
      readRates,
    );
    expect(readRates).toHaveBeenCalledWith("2026-11-22", "2026-11-29");
    expect(result.total).toEqual({ currency: "GBP", minorUnits: "18000" });
    expect(result.wallets[1]).toMatchObject({
      amount: { currency: "EUR", minorUnits: "10000" },
      observedDate: "2026-11-01",
      converted: { currency: "GBP", minorUnits: "8500" },
      rate: rate(),
    });
    expect(result.wallets).toHaveLength(3);
  });

  it("uses the latest observation per provider, account and currency rather than summing historical balances", async () => {
    const later = row("GBP", "12000", "2026-11-03");
    const sameNameEur = row("EUR", "10000", "2026-11-03", "GBP");
    const result = await cashValuation(
      [row("GBP", "10000"), later, sameNameEur],
      "2026-11-29",
      async () => [rate()],
    );
    expect(result.wallets).toHaveLength(2);
    expect(result.wallets[0]).toMatchObject({
      amount: { currency: "GBP", minorUnits: "12000" },
      observedDate: "2026-11-03",
    });
    expect(result.total?.minorUnits).toBe("20500");
  });

  it("keeps independent wallets and uses their recorded closing balance despite nonzero openings or unreviewed movements", async () => {
    const first = row("GBP", "10000");
    first.evidence.amount = { currency: "GBP", minorUnits: "1000" };
    first.evidence.balance = { currency: "GBP", minorUnits: "10000" };
    const readRates = vi.fn(async () => []);
    const result = await cashValuation(
      [first, row("GBP", "3000", "2026-11-02", "second")],
      "2026-11-30",
      readRates,
    );
    expect(result.total?.minorUnits).toBe("13000");
    expect(readRates).not.toHaveBeenCalled();
  });

  it("keeps an empty EUR wallet at zero without needing a rate", async () => {
    const readRates = vi.fn(async () => []);
    const result = await cashValuation(
      [row("GBP", "100"), row("EUR", "0")],
      "2026-11-30",
      readRates,
    );
    expect(result.total?.minorUnits).toBe("100");
    expect(result.wallets[1]).toMatchObject({
      converted: { currency: "GBP", minorUnits: "0" },
      rate: null,
      issue: null,
    });
    expect(readRates).not.toHaveBeenCalled();
  });

  it.each([{ rates: [] }, { rates: [rate("2026-12-01")] }, { rates: [rate("2026-11-21")] }])(
    "withholds the entire subtotal when EUR has no usable prior rate",
    async ({ rates }) => {
      const result = await cashValuation(
        [row("GBP", "100"), row("EUR", "100")],
        "2026-11-29",
        async () => rates,
      );
      expect(result.total).toBeNull();
      expect(result.missingCount).toBe(1);
      expect(result.wallets[1]?.issue).toBe("missing-rate");
      expect(result.wallets[0]?.converted?.minorUnits).toBe("100");
    },
  );

  it("values GBP, EUR and USD wallets into any configured reporting currency (EUR, USD, GBP)", async () => {
    const eurRates: ReportingRate[] = [
      {
        date: "2026-11-27",
        currency: "GBP",
        baseCurrency: "EUR",
        baseUnitsPerUnit: "1.20",
        sourceUrl: "https://example.test/ecb",
      },
      {
        date: "2026-11-27",
        currency: "USD",
        baseCurrency: "EUR",
        baseUnitsPerUnit: "0.90",
        sourceUrl: "https://example.test/ecb",
      },
    ];
    const result = await cashValuation(
      [row("EUR", "10000"), row("GBP", "10000"), row("USD", "10000")],
      "2026-11-29",
      async () => eurRates,
      "EUR",
    );
    expect(result.currency).toBe("EUR");
    expect(result.missingCount).toBe(0);
    // 100.00 EUR + (100.00 * 1.20 = 120.00 EUR) + (100.00 * 0.90 = 90.00 EUR) = 310.00 EUR
    expect(result.total).toEqual({ currency: "EUR", minorUnits: "31000" });
  });

  it("withholds cash without evidence, for unsupported currencies or conflicting latest-day files", async () => {
    expect((await cashValuation([], "2026-11-30", async () => [])).total).toBeNull();
    const chf = await cashValuation(
      [row("GBP", "100"), row("CHF", "100")],
      "2026-11-30",
      async () => [],
    );
    expect(chf.total).toBeNull();
    expect(chf.wallets[1]?.issue).toBe("unsupported-currency");
    const first = row("GBP", "100");
    const second = row("GBP", "200");
    second.source_file_hash = "independent";
    const ambiguous = await cashValuation([first, second], "2026-11-30", async () => []);
    expect(ambiguous.total).toBeNull();
    expect(ambiguous.wallets[0]).toMatchObject({
      issue: "ambiguous-balance",
      amount: null,
      observedDate: "2026-11-01",
    });
    const missing = row("GBP", "100");
    missing.evidence.balance = { currency: "EUR", minorUnits: "100" };
    expect((await cashValuation([missing], "2026-11-30", async () => [])).wallets[0]?.issue).toBe(
      "missing-balance",
    );
  });
});
