import { expect, it } from "vitest";
import { matchesTransactionPeriod, reportReturnHref, transactionPeriod } from "./transaction-scope";

const period = { from: "2026-10-01", to: "2026-10-31" };

it("includes both boundary dates and rejects incomplete, invalid and ambiguous periods", () => {
  expect(transactionPeriod(new URLSearchParams())).toBeUndefined();
  expect(transactionPeriod(new URLSearchParams(period))).toEqual(period);
  for (const query of [
    "reviewScope=report",
    "from=2026-10-01",
    "to=2026-10-31",
    "from=2026-02-30&to=2026-03-01",
    "from=2026-10-31&to=2026-10-01",
    "from=2026-10-01&from=2026-09-01&to=2026-10-31",
    "from=2026-10-01&to=2026-10-31&to=2026-11-30",
  ]) {
    const invalid = transactionPeriod(new URLSearchParams(query));
    expect(invalid).toBeNull();
    expect(matchesTransactionPeriod("2026-10-10", invalid)).toBe(false);
  }
  expect(matchesTransactionPeriod(period.from, period)).toBe(true);
  expect(matchesTransactionPeriod(period.to, period)).toBe(true);
  expect(matchesTransactionPeriod("2026-09-30", period)).toBe(false);
  expect(matchesTransactionPeriod("2026-11-01", period)).toBe(false);
  expect(matchesTransactionPeriod("2026-10-10", undefined)).toBe(true);
});

it("rebuilds same-company report links with the scoped dates and known display filters", () => {
  const href = reportReturnHref(
    "studio",
    "/app/companies/studio/reports/profit-and-loss?month=2026-09&currency=EUR&wallet=Main+EUR&category=hosting&returnTo=https://example.test#expenses",
    period,
  );
  expect(href).toBe(
    "/app/companies/studio/reports/profit-and-loss?from=2026-10-01&to=2026-10-31&currency=EUR&wallet=Main+EUR&category=hosting#expenses",
  );
  expect(reportReturnHref("studio", "/app/companies/studio/reports", period)).toBe(
    "/app/companies/studio/reports?from=2026-10-01&to=2026-10-31",
  );
});

it("does not offer external, cross-company or unsupported return destinations", () => {
  for (const value of [
    "https://example.test/app/companies/studio/reports",
    "//example.test/app/companies/studio/reports",
    "/\\example.test/app/companies/studio/reports",
    "javascript:alert(1)",
    "/app/companies/other/reports",
    "/app/companies/studio/reports-fake",
    "/app/companies/studio/reports/balance-sheet",
    "/app/companies/studio/reports\n",
  ])
    expect(reportReturnHref("studio", value, period)).toBeUndefined();
  expect(reportReturnHref("studio", "/app/companies/studio/reports", null)).toBeUndefined();
});
