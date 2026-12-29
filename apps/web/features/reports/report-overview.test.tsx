// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShellProvider } from "@/features/shell/shell-context";
import type { ReportOverview } from "@/lib/reports";
import { ReportOverviewScreen } from "./report-overview";

const navigation = vi.hoisted(() => ({
  push: vi.fn(),
  query: "currency=GBP&from=2026-10-01&to=2026-11-30",
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navigation.push }),
  usePathname: () => "/app/companies/studio/reports",
  useSearchParams: () => new URLSearchParams(navigation.query),
}));
vi.mock("next/dynamic", () => ({
  default: () => (props: { points: unknown }) => (
    <output data-testid="plot">{JSON.stringify(props.points)}</output>
  ),
}));

const gbp = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
const eur = (minorUnits: string) => ({ currency: "EUR" as const, minorUnits });
const company = {
  id: "studio",
  name: "Example Studio",
  businessProfile: { countryCode: "GB" as const, businessType: "limited-company" as const },
};
const report: ReportOverview = {
  period: { from: "2026-10-01", to: "2026-11-30" },
  pendingReviewCount: 2,
  performance: [
    { currency: "GBP", income: gbp("5000"), expenses: gbp("6000"), profit: gbp("-1000") },
    { currency: "EUR", income: eur("3000"), expenses: eur("1000"), profit: eur("2000") },
  ],
  monthly: [
    { month: "2026-10", currency: "GBP", income: gbp("5000"), expenses: gbp("3000") },
    { month: "2026-11", currency: "GBP", income: gbp("0"), expenses: gbp("3000") },
    { month: "2026-11", currency: "EUR", income: eur("3000"), expenses: eur("1000") },
  ],
  spending: [
    { categoryId: "travel /rail", categoryName: "Travel", amount: gbp("1000") },
    { categoryId: "software", categoryName: "Software", amount: gbp("5000") },
    { categoryId: "supplies", categoryName: "Supplies", amount: eur("1000") },
  ],
  wallets: [
    {
      account: "Business",
      currency: "GBP",
      points: [
        { date: "2026-10-01", balance: gbp("10000"), observedDate: "2026-10-01" },
        { date: "2026-11-01", balance: null, observedDate: null },
        { date: "2026-11-30", balance: gbp("9000"), observedDate: "2026-11-28" },
      ],
    },
    {
      account: "Savings",
      currency: "GBP",
      points: [{ date: "2026-11-30", balance: gbp("20000"), observedDate: "2026-11-30" }],
    },
    {
      account: "Euro",
      currency: "EUR",
      points: [{ date: "2026-11-30", balance: eur("8000"), observedDate: "2026-11-30" }],
    },
  ],
};

function show(value = report, initialCurrency?: string) {
  return render(
    <ShellProvider value={{ company, companies: [company], email: "founder@example.test" }}>
      <ReportOverviewScreen report={value} today="2026-12-07" initialCurrency={initialCurrency} />
    </ShellProvider>,
  );
}

afterEach(() => {
  cleanup();
  navigation.push.mockClear();
  navigation.query = "currency=GBP&from=2026-10-01&to=2026-11-30";
});

it("shows profit/loss, grouped monthly values and ranked category links for one currency", () => {
  show();
  expect(screen.getByText("−£10.00 GBP")).toBeTruthy();
  expect(screen.getByText("Some transactions still need review")).toBeTruthy();
  expect(screen.queryByText("€20.00 EUR")).toBeNull();
  const spending = screen.getByRole("heading", { name: "Spending by category" }).closest("section");
  if (!spending) throw new Error("Missing spending card");
  const links = within(within(spending).getAllByRole("list").at(-1) ?? spending).getAllByRole(
    "link",
  );
  expect(links.map((link) => link.textContent)).toEqual(["Software£50.00 GBP", "Travel£10.00 GBP"]);
  const href = new URL(links[1]?.getAttribute("href") ?? "", "https://example.test");
  expect(href.pathname).toBe("/app/companies/studio/reports/profit-and-loss");
  expect(href.hash).toBe("#expenses");
  expect(Object.fromEntries(href.searchParams)).toEqual({
    from: "2026-10-01",
    to: "2026-11-30",
    currency: "GBP",
    category: "travel /rail",
  });
  const monthlyPlot = screen.getAllByTestId("plot")[0]?.textContent;
  expect(monthlyPlot).toContain('"values":[50,30]');
  expect(monthlyPlot).toContain('"values":[0,30]');
  expect(screen.getAllByTestId("plot")).toHaveLength(2);
});

it("preserves missing wallet evidence as gaps and switches wallet without losing period or currency", () => {
  show();
  expect(screen.getAllByTestId("plot")[1]?.textContent).toContain('"values":[null]');
  expect(screen.getAllByTestId("plot")[1]?.textContent).toContain('"labels":["Not available"]');
  fireEvent.change(screen.getByRole("combobox", { name: "Wallet" }), {
    target: { value: "Savings" },
  });
  expect(screen.getAllByTestId("plot")[1]?.textContent).toContain('"values":[200]');
  const [href] = navigation.push.mock.calls.at(-1) ?? [];
  expect(Object.fromEntries(new URL(href, "https://example.test").searchParams)).toEqual({
    from: "2026-10-01",
    to: "2026-11-30",
    currency: "GBP",
    wallet: "Savings",
  });
});

it("changes currency without combining amounts or retaining an incompatible wallet", () => {
  show();
  fireEvent.change(screen.getByRole("combobox", { name: "Currency" }), {
    target: { value: "EUR" },
  });
  expect(screen.getByText("€20.00 EUR")).toBeTruthy();
  expect(screen.queryByText("−£10.00 GBP")).toBeNull();
  expect(
    within(screen.getByRole("combobox", { name: "Wallet" })).getByRole("option", { selected: true })
      .textContent,
  ).toBe("Euro · EUR");
  expect(screen.getAllByTestId("plot")[1]?.textContent).toContain('"values":[80]');
  const [href] = navigation.push.mock.calls.at(-1) ?? [];
  expect(Object.fromEntries(new URL(href, "https://example.test").searchParams)).toEqual({
    from: "2026-10-01",
    to: "2026-11-30",
    currency: "EUR",
  });
});

it("carries the date and currency context into each detailed report", () => {
  navigation.query += "&wallet=Savings";
  show();
  const detailLinks = within(screen.getByRole("navigation", { name: "Reports" }));
  for (const [label, route] of [
    ["Balance sheet", "balance-sheet"],
    ["Director loans", "director-loans"],
    ["Bank statements", "bank-statements"],
  ]) {
    const href = new URL(
      detailLinks.getByRole("link", { name: label }).getAttribute("href") ?? "",
      "https://example.test",
    );
    expect(href.pathname).toBe(`/app/companies/studio/reports/${route}`);
    expect(href.searchParams.get("from")).toBe("2026-10-01");
    expect(href.searchParams.get("to")).toBe("2026-11-30");
    expect(href.searchParams.get("currency")).toBe("GBP");
    expect(href.searchParams.get("wallet")).toBe("Savings");
    if (route !== "bank-statements") expect(href.searchParams.get("asOf")).toBe("2026-11-30");
  }
  expect(detailLinks.queryByRole("link", { name: "Bank accounts" })).toBeNull();
  expect(detailLinks.getByRole("link", { current: "page" }).textContent).toBe("Overview");
});

it("keeps empty charts and unavailable metrics honest", () => {
  show({
    period: report.period,
    performance: [],
    monthly: [],
    spending: [],
    wallets: [],
    pendingReviewCount: 0,
  });
  expect(screen.getAllByText("Not available")).toHaveLength(3);
  expect(screen.queryByText(/£0.00/)).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Currency" })).toBeNull();
});

it("defaults a UK company to observed GBP and honours an explicit currency", () => {
  navigation.query = "";
  const view = show();
  expect(screen.getByText("−£10.00 GBP")).toBeTruthy();
  view.unmount();
  show(report, "EUR");
  expect(screen.getByText("€20.00 EUR")).toBeTruthy();
});

it("opens only report-period transactions needing review and retains report choices for return", () => {
  navigation.query = "month=2026-11&currency=EUR&wallet=Euro";
  show();
  const href = new URL(
    screen.getByRole("link", { name: "Review transactions" }).getAttribute("href") ?? "",
    "https://example.test",
  );
  expect(href.pathname).toBe("/app/companies/studio/transactions");
  expect(Object.fromEntries(href.searchParams)).toEqual({
    view: "review",
    from: "2026-10-01",
    to: "2026-11-30",
    reviewScope: "report",
    returnTo:
      "/app/companies/studio/reports?currency=EUR&wallet=Euro&from=2026-10-01&to=2026-11-30",
  });
});
