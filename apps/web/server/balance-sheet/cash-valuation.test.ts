import type { FxRateInput } from "@ambial/core/fx";
import type { Currency } from "@ambial/core/money";
import { describe, expect, it, vi } from "vitest";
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
const rate = (date = "2026-11-27", value = "0.85", to: Currency = "GBP"): FxRateInput => ({
  date,
  from: "EUR",
  to,
  rate: value,
  source: "https://example.test/ecb",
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
      rate: expect.objectContaining({
        date: "2026-11-27",
        currency: "EUR",
        baseCurrency: "GBP",
        baseUnitsPerUnit: "0.85",
        sourceUrl: "https://example.test/ecb",
        method: "direct",
      }),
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

  it("values multi-currency wallets (GBP, EUR, USD, CHF, JPY) into any ECB reporting currency via exact EUR triangulation", async () => {
    const ecbRates: FxRateInput[] = [
      rate("2026-11-27", "0.80", "GBP"),
      rate("2026-11-27", "1.25", "USD"),
      rate("2026-11-27", "0.96", "CHF"),
      rate("2026-11-27", "160", "JPY"),
    ];
    const result = await cashValuation(
      [
        row("EUR", "10000"), // €100.00
        row("GBP", "8000"), // £80.00 = €100.00
        row("USD", "12500"), // $125.00 = €100.00
        row("CHF", "9600"), // CHF 96.00 = €100.00
        row("JPY", "16000"), // ¥16,000 = €100.00
      ],
      "2026-11-29",
      async () => ecbRates,
      "GBP",
    );
    expect(result.currency).toBe("GBP");
    expect(result.missingCount).toBe(0);
    // 5 wallets each worth €100.00 (= £80.00) -> £400.00 exact
    expect(result.total).toEqual({ currency: "GBP", minorUnits: "40000" });
  });

  it("withholds cash without evidence, for nonzero non-ECB currencies (KWD) or conflicting latest-day files, while allowing zero KWD balances", async () => {
    expect((await cashValuation([], "2026-11-30", async () => [])).total).toBeNull();
    const zeroKwd = await cashValuation(
      [row("GBP", "100"), row("KWD", "0")],
      "2026-11-30",
      async () => [],
    );
    expect(zeroKwd.total).toEqual({ currency: "GBP", minorUnits: "100" });
    expect(zeroKwd.missingCount).toBe(0);
    expect(zeroKwd.wallets[1]).toMatchObject({
      converted: { currency: "GBP", minorUnits: "0" },
      rate: null,
      issue: null,
    });
    const kwd = await cashValuation(
      [row("GBP", "100"), row("KWD", "1000")],
      "2026-11-30",
      async () => [],
    );
    expect(kwd.total).toBeNull();
    expect(kwd.wallets[1]?.issue).toBe("unsupported-currency");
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

  it("withholds cash valuation when a dormant or transaction-bearing wallet has an unresolved boundary after the selected balance", async () => {
    const dormantUnresolved = await cashValuation([], "2026-03-03", async () => [], "GBP", [
      {
        wallet_id: "wal_dormant",
        provider: "starling",
        account: "Dormant",
        currency: "GBP",
        minor_units: "5000",
        observed_date: "2026-03-01",
        observed_at: new Date("2026-03-01T12:00:00Z"),
        unresolved_from_date: "2026-03-02",
      },
    ]);
    expect(dormantUnresolved.total).toBeNull();
    expect(dormantUnresolved.missingCount).toBe(1);
    expect(dormantUnresolved.wallets[0]?.issue).toBe("missing-balance");

    // Multiple linked boundaries: an earlier unresolved_from_date (15 Jan) must not hide a later
    // boundary (2 Mar) strictly after the 1 Mar balance observation on dormant or active wallets.
    const multiBoundaryDormant = await cashValuation([], "2026-03-03", async () => [], "GBP", [
      {
        wallet_id: "wal_multi_dormant",
        provider: "enable-banking",
        account: "Linked Dormant",
        currency: "GBP",
        minor_units: "5000",
        observed_date: "2026-03-01",
        observed_at: new Date("2026-03-01T12:00:00Z"),
        unresolved_from_date: "2026-01-15",
        latest_unresolved_from_date: "2026-03-02",
      },
    ]);
    expect(multiBoundaryDormant.total).toBeNull();
    expect(multiBoundaryDormant.missingCount).toBe(1);
    expect(multiBoundaryDormant.wallets[0]?.issue).toBe("missing-balance");

    const txRow = row("GBP", "5000", "2026-02-20", "Operating");
    txRow.wallet_id = "wal_multi_tx";
    txRow.wallet_name = "Operating";
    const multiBoundaryTx = await cashValuation([txRow], "2026-03-03", async () => [], "GBP", [
      {
        wallet_id: "wal_multi_tx",
        provider: "enable-banking",
        account: "Operating",
        currency: "GBP",
        minor_units: "5000",
        observed_date: "2026-03-01",
        observed_at: new Date("2026-03-01T12:00:00Z"),
        unresolved_from_date: "2026-01-15",
        latest_unresolved_from_date: "2026-03-02",
      },
    ]);
    expect(multiBoundaryTx.total).toBeNull();
    expect(multiBoundaryTx.missingCount).toBe(1);
    expect(multiBoundaryTx.wallets[0]?.issue).toBe("missing-balance");
  });
});
