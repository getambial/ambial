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
vi.mock("@/app/app/companies/[companyId]/settings/period-lock-actions", () => ({
  loadPeriodLockReadinessAction: vi.fn(),
  updatePeriodLockAction: vi.fn(),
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
  businessProfile: { countryCode: "GB" as const, businessType: "uk-ltd" as const },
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

it("ranks category spending per currency, preserves wallet null gaps, and resets wallet on currency switch", () => {
  show();
  const monthlyPlot = JSON.parse(screen.getAllByTestId("plot")[0]?.textContent ?? "[]");
  expect(monthlyPlot.map((p: { values: number[] }) => p.values)).toEqual([
    [50, 30],
    [0, 30],
  ]);

  const walletPlot = JSON.parse(screen.getAllByTestId("plot")[1]?.textContent ?? "[]");
  expect(walletPlot.map((p: { values: (number | null)[] }) => p.values)).toEqual([
    [100],
    [null],
    [90],
  ]);

  const spendingLinks = screen
    .getAllByRole("link")
    .filter((link) => (link.getAttribute("href") ?? "").includes("#expenses"));
  expect(
    spendingLinks.map((link) =>
      new URL(link.getAttribute("href") ?? "", "https://example.test").searchParams.get("category"),
    ),
  ).toEqual(["software", "travel /rail"]);

  fireEvent.change(screen.getByRole("combobox", { name: "Wallet" }), {
    target: { value: "Savings" },
  });
  const [walletHref] = navigation.push.mock.calls.at(-1) ?? [];
  expect(Object.fromEntries(new URL(walletHref, "https://example.test").searchParams)).toEqual({
    from: "2026-10-01",
    to: "2026-11-30",
    currency: "GBP",
    wallet: "Savings",
  });

  // Switching to EUR must drop the GBP wallet param and switch plot series to EUR wallet
  fireEvent.change(screen.getByRole("combobox", { name: "Currency" }), {
    target: { value: "EUR" },
  });
  const eurWalletPlot = JSON.parse(screen.getAllByTestId("plot")[1]?.textContent ?? "[]");
  expect(eurWalletPlot.map((p: { values: (number | null)[] }) => p.values)).toEqual([[80]]);
  const [currencyHref] = navigation.push.mock.calls.at(-1) ?? [];
  expect(Object.fromEntries(new URL(currencyHref, "https://example.test").searchParams)).toEqual({
    from: "2026-10-01",
    to: "2026-11-30",
    currency: "EUR",
  });
});

it("carries period, currency, wallet, and returnTo context into detailed report and review links", () => {
  navigation.query = "month=2026-11&currency=EUR&wallet=Euro";
  show();
  const nav = within(screen.getByRole("navigation", { name: "Reports" }));
  const balanceSheetHref = new URL(
    nav
      .getAllByRole("link")
      .find((link) => (link.getAttribute("href") ?? "").includes("/balance-sheet"))
      ?.getAttribute("href") ?? "",
    "https://example.test",
  );
  expect(Object.fromEntries(balanceSheetHref.searchParams)).toEqual({
    from: "2026-10-01",
    to: "2026-11-30",
    currency: "EUR",
    wallet: "Euro",
    asOf: "2026-11-30",
  });

  const reviewLink = screen
    .getAllByRole("link")
    .find((link) => (link.getAttribute("href") ?? "").includes("reviewScope=report"));
  const reviewHref = new URL(reviewLink?.getAttribute("href") ?? "", "https://example.test");
  expect(reviewHref.pathname).toBe("/app/companies/studio/transactions");
  expect(Object.fromEntries(reviewHref.searchParams)).toEqual({
    view: "review",
    from: "2026-10-01",
    to: "2026-11-30",
    reviewScope: "report",
    returnTo:
      "/app/companies/studio/reports?currency=EUR&wallet=Euro&from=2026-10-01&to=2026-11-30",
  });
});

it("omits currency selector and defaults GB companies to GBP when no currency is in the URL", () => {
  navigation.query = "";
  const empty = show({
    period: report.period,
    performance: [],
    monthly: [],
    spending: [],
    wallets: [],
    pendingReviewCount: 0,
  });
  expect(screen.queryByRole("combobox", { name: "Currency" })).toBeNull();
  empty.unmount();

  const gbDefault = show();
  expect((screen.getByRole("combobox", { name: "Currency" }) as HTMLSelectElement).value).toBe(
    "GBP",
  );
  gbDefault.unmount();

  show(report, "EUR");
  expect((screen.getByRole("combobox", { name: "Currency" }) as HTMLSelectElement).value).toBe(
    "EUR",
  );
});

it("disambiguates duplicate wallet names by durable walletId and resolves exact IDs before legacy display names", () => {
  const duplicateReport: ReportOverview = {
    ...report,
    wallets: [
      {
        walletId: "wal_alpha",
        account: "Main",
        currency: "GBP",
        points: [{ date: "2026-11-30", balance: gbp("10000"), observedDate: "2026-11-30" }],
      },
      {
        walletId: "wal_beta",
        account: "Main",
        currency: "GBP",
        points: [{ date: "2026-11-30", balance: gbp("25000"), observedDate: "2026-11-30" }],
      },
    ],
  };

  navigation.query = "currency=GBP&from=2026-10-01&to=2026-11-30";
  const firstRender = show(duplicateReport);
  const select = screen.getByRole("combobox", { name: "Wallet" }) as HTMLSelectElement;
  expect([...select.options].map((opt) => ({ value: opt.value, text: opt.text }))).toEqual([
    { value: "wal_alpha", text: "Main (1) · GBP" },
    { value: "wal_beta", text: "Main (2) · GBP" },
  ]);

  fireEvent.change(select, { target: { value: "wal_beta" } });
  const [href] = navigation.push.mock.calls.at(-1) ?? [];
  expect(Object.fromEntries(new URL(href, "https://example.test").searchParams)).toEqual({
    from: "2026-10-01",
    to: "2026-11-30",
    currency: "GBP",
    wallet: "wal_beta",
  });
  const plotAfterSwitch = JSON.parse(screen.getAllByTestId("plot")[1]?.textContent ?? "[]");
  expect(plotAfterSwitch.map((p: { values: (number | null)[] }) => p.values)).toEqual([[250]]);
  firstRender.unmount();

  // Exact durable walletId match must take precedence even if an earlier wallet is renamed to that ID
  const collidingNameReport: ReportOverview = {
    ...report,
    wallets: [
      {
        walletId: "wal_first",
        account: "wal_second",
        currency: "GBP",
        points: [{ date: "2026-11-30", balance: gbp("1000"), observedDate: "2026-11-30" }],
      },
      {
        walletId: "wal_second",
        account: "Operating",
        currency: "GBP",
        points: [{ date: "2026-11-30", balance: gbp("99000"), observedDate: "2026-11-30" }],
      },
    ],
  };
  navigation.query = "currency=GBP&from=2026-10-01&to=2026-11-30&wallet=wal_second";
  show(collidingNameReport);
  expect((screen.getByRole("combobox", { name: "Wallet" }) as HTMLSelectElement).value).toBe(
    "wal_second",
  );
  const collidingPlot = JSON.parse(screen.getAllByTestId("plot")[1]?.textContent ?? "[]");
  expect(collidingPlot.map((p: { values: (number | null)[] }) => p.values)).toEqual([[990]]);
});
