// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShellProvider } from "@/features/shell/shell-context";
import type { ProfitAndLossReport } from "@/lib/reports";
import { ProfitAndLoss } from "./profit-and-loss";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/app/companies/studio/reports/profit-and-loss",
  useSearchParams: () => new URLSearchParams("currency=EUR&category=software"),
}));
const gbp = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
const eur = (minorUnits: string) => ({ currency: "EUR" as const, minorUnits });
const usd = (minorUnits: string) => ({ currency: "USD" as const, minorUnits });
const company = { id: "studio", name: "Example Studio" };
const rate = {
  date: "2026-11-06",
  currency: "EUR" as const,
  baseCurrency: "GBP" as const,
  baseUnitsPerUnit: "0.5",
  sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
};
const report: ProfitAndLossReport = {
  performance: [
    { currency: "GBP", income: gbp("10000"), expenses: gbp("0"), profit: gbp("10000") },
    { currency: "EUR", income: eur("10000"), expenses: eur("4000"), profit: eur("6000") },
    { currency: "USD", income: usd("0"), expenses: usd("5000"), profit: usd("-5000") },
  ],
  pendingReviewCount: 0,
  issuedInvoices: [
    { id: "invoice /one", number: "INV-001", date: "2026-11-08", amount: eur("10000") },
  ],
  approvedTransactions: [
    {
      transactionId: "bank-one",
      description: "Hosting",
      date: "2026-11-08",
      category: "software",
      categoryName: "Software",
      amount: eur("4000"),
    },
    {
      transactionId: "personal-one",
      personalExpenseId: "personal-one",
      description: "Software",
      expenseDescription: "Design subscription",
      date: "2026-11-08",
      category: "software",
      categoryName: "Software",
      amount: usd("5000"),
    },
  ],
  spending: [
    { categoryId: "software", categoryName: "Software", amount: eur("4000") },
    { categoryId: "software", categoryName: "Software", amount: usd("5000") },
  ],
  valuation: {
    currency: "GBP",
    income: gbp("15000"),
    expenses: gbp("6000"),
    profit: gbp("9000"),
    missingCount: 0,
    entries: [
      {
        id: "domestic",
        kind: "invoice",
        date: "2026-11-08",
        amount: gbp("10000"),
        converted: gbp("10000"),
        rate: null,
      },
      {
        id: "invoice /one",
        kind: "invoice",
        date: "2026-11-08",
        amount: eur("10000"),
        converted: gbp("5000"),
        rate,
      },
      {
        id: "bank-one",
        kind: "bank-expense",
        date: "2026-11-08",
        amount: eur("4000"),
        converted: gbp("2000"),
        rate,
      },
      {
        id: "personal-one",
        kind: "personal-expense",
        date: "2026-11-08",
        amount: usd("5000"),
        converted: gbp("4000"),
        rate: { ...rate, currency: "USD", baseUnitsPerUnit: "0.8" },
      },
    ],
  },
};

function show(value = report, currency?: string, category?: string) {
  render(
    <ShellProvider value={{ company, companies: [company], email: "founder@example.test" }}>
      <ProfitAndLoss
        {...value}
        period={{ from: "2026-11-01", to: "2026-11-30" }}
        currency={currency}
        category={category}
      />
    </ShellProvider>,
  );
}
afterEach(cleanup);

it("keeps full company reporting totals distinct from filtered original-currency figures", () => {
  show(report, "EUR", "software");
  const reporting = within(screen.getByRole("table", { name: "Company totals in GBP" }));
  expect(reporting.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
    "GBP",
    "£150.00 GBP",
    "£60.00 GBP",
    "£90.00 GBP",
  ]);
  expect(screen.getByRole("heading", { name: "Original currencies" })).toBeTruthy();
  const originals = within(screen.getByRole("table", { name: "Profit and loss" }));
  expect(originals.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
    "EUR",
    "€100.00 EUR",
    "€40.00 EUR",
    "€60.00 EUR",
  ]);
});

it("traces each foreign source with its original amount, GBP equivalent and publication evidence", () => {
  show();
  const details = within(screen.getByRole("table", { name: "Currency conversion details" }));
  expect(details.getByRole("link", { name: "INV-001" }).getAttribute("href")).toBe(
    "/app/companies/studio/invoices?invoice=invoice%20%2Fone",
  );
  expect(details.getByRole("link", { name: "Hosting" }).getAttribute("href")).toBe(
    "/app/companies/studio/transactions?item=bank-one",
  );
  expect(details.getByRole("link", { name: "Design subscription" }).getAttribute("href")).toBe(
    "/app/companies/studio/transactions?personalExpense=personal-one",
  );
  expect(details.getByText("€100.00 EUR")).toBeTruthy();
  expect(details.getByText("£50.00 GBP")).toBeTruthy();
  expect(details.getAllByText("1 EUR = 0.5 GBP")).toHaveLength(2);
  expect(details.getByText("1 USD = 0.8 GBP")).toBeTruthy();
  expect(
    details
      .getAllByRole("link", { name: "ECB rate published 6 Nov 2026" })[0]
      ?.getAttribute("href"),
  ).toBe(rate.sourceUrl);
  expect(details.getAllByText("8 Nov 2026")).toHaveLength(3);
  expect(details.queryByText("£100.00 GBP")).toBeNull();
});

it("flags missing reference rates and withholds affected totals without inventing zeros", () => {
  if (!report.valuation) throw new Error("Missing valuation fixture");
  const entries = report.valuation.entries.map((entry) =>
    entry.id === "invoice /one" ? { ...entry, converted: null, rate: null } : entry,
  );
  show({
    ...report,
    valuation: { ...report.valuation, entries, income: null, profit: null, missingCount: 1 },
  });
  const reporting = within(screen.getByRole("table", { name: "Company totals in GBP" }));
  expect(reporting.getAllByText("Not available")).toHaveLength(2);
  expect(reporting.getByText("£60.00 GBP")).toBeTruthy();
  expect(screen.getByText("Exchange rates are missing")).toBeTruthy();
  const details = within(screen.getByRole("table", { name: "Currency conversion details" }));
  expect(details.getByText("Reference exchange rate missing")).toBeTruthy();
  expect(details.getByText("Not available")).toBeTruthy();
  expect(details.queryByText("£0.00 GBP")).toBeNull();
});

it("avoids a second summary for domestic-only activity", () => {
  if (!report.valuation) throw new Error("Missing valuation fixture");
  show({
    ...report,
    valuation: {
      ...report.valuation,
      entries: report.valuation.entries.filter((entry) => entry.amount.currency === "GBP"),
    },
  });
  expect(screen.queryByRole("heading", { name: "Company totals in GBP" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Original currencies" })).toBeNull();
  expect(screen.getByRole("table", { name: "Profit and loss" })).toBeTruthy();
});

it("keeps the original-currency report when no reporting valuation is available", () => {
  show({ ...report, valuation: null });
  expect(screen.queryByRole("heading", { name: "Company totals in GBP" })).toBeNull();
  expect(screen.queryByText("Currency conversion details")).toBeNull();
  expect(screen.getByRole("table", { name: "Profit and loss" })).toBeTruthy();
});

it("places the review warning by company totals once", () => {
  show({ ...report, pendingReviewCount: 2 });
  const companyTotals = within(screen.getByRole("region", { name: "Company totals in GBP" }));
  expect(companyTotals.getByText(/2 transactions still to review/)).toBeTruthy();
  expect(screen.getAllByText(/2 transactions still to review/)).toHaveLength(1);
});

it.each(["foreign", "domestic", "unavailable"])(
  "opens the same scoped review from %s reporting totals with one warning",
  (variant) => {
    const valuation = variant === "unavailable" ? null : report.valuation;
    show(
      {
        ...report,
        pendingReviewCount: 2,
        valuation:
          valuation && variant === "domestic"
            ? {
                ...valuation,
                entries: valuation.entries.filter((entry) => entry.amount.currency === "GBP"),
              }
            : valuation,
      },
      "EUR",
      "software",
    );
    const links = screen.getAllByRole("link", { name: "Review transactions" });
    expect(links).toHaveLength(1);
    expect(screen.getAllByText(/2 transactions still to review/)).toHaveLength(1);
    const href = new URL(links[0]?.getAttribute("href") ?? "", "https://example.test");
    expect(href.pathname).toBe("/app/companies/studio/transactions");
    expect(Object.fromEntries(href.searchParams)).toEqual({
      view: "review",
      from: "2026-11-01",
      to: "2026-11-30",
      reviewScope: "report",
      returnTo:
        "/app/companies/studio/reports/profit-and-loss?currency=EUR&category=software&from=2026-11-01&to=2026-11-30",
    });
  },
);

it("omits the review link when every report transaction is reviewed", () => {
  show();
  expect(screen.queryByRole("link", { name: "Review transactions" })).toBeNull();
});
