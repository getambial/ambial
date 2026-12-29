// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ShellProvider } from "@/features/shell/shell-context";
import type { CompanyReport } from "@/lib/reports";
import { BalanceSheet } from "./balance-sheet";

type Sheet = CompanyReport["balanceSheet"];
const money = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
const company = { id: "studio", name: "Example Studio" };

function show(balanceSheet: Sheet) {
  render(
    <ShellProvider value={{ company, companies: [company], email: "founder@example.test" }}>
      <BalanceSheet balanceSheet={balanceSheet} />
    </ShellProvider>,
  );
}

afterEach(cleanup);

it("groups balances and traces signed source entries to the right records", () => {
  show({
    currencies: ["GBP"],
    issues: [],
    lines: [
      {
        account: "cash",
        amount: money("10000"),
        entries: [
          {
            source: {
              kind: "transaction",
              id: "bank /one",
              label: "Director deposit",
              date: "2026-11-01",
            },
            amount: money("10000"),
          },
        ],
      },
      {
        account: "receivables",
        amount: money("2400"),
        entries: [
          {
            source: { kind: "invoice", id: "invoice-one", label: "INV-001", date: "2026-11-03" },
            amount: money("2400"),
          },
        ],
      },
      {
        account: "director-payable",
        amount: money("13100"),
        entries: [
          {
            source: {
              kind: "personal-expense",
              id: "personal-one",
              label: "Hosting",
              date: "2026-11-04",
            },
            amount: money("3100"),
          },
          {
            source: {
              kind: "transaction",
              id: "bank /one",
              label: "Director deposit",
              date: "2026-11-01",
            },
            amount: money("10000"),
          },
        ],
      },
      {
        account: "earnings",
        amount: money("-700"),
        entries: [
          {
            source: { kind: "invoice", id: "invoice-one", label: "INV-001", date: "2026-11-03" },
            amount: money("2400"),
          },
          {
            source: {
              kind: "personal-expense",
              id: "personal-one",
              label: "Hosting",
              date: "2026-11-04",
            },
            amount: money("-3100"),
          },
        ],
      },
    ],
  });
  const sheet = within(screen.getByRole("table", { name: "Balance sheet" }));
  for (const label of ["Assets", "Liabilities", "Equity"])
    expect(sheet.getByText(label)).toBeTruthy();
  expect(sheet.getByText("Total assets").closest("tr")?.textContent).toBe(
    "Total assets£124.00 GBP",
  );
  expect(sheet.getByText("Total liabilities").closest("tr")?.textContent).toBe(
    "Total liabilities£131.00 GBP",
  );
  expect(sheet.getByText("Total equity").closest("tr")?.textContent).toBe("Total equity−£7.00 GBP");
  expect(sheet.getByText("Total liabilities and equity").closest("tr")?.textContent).toBe(
    "Total liabilities and equity£124.00 GBP",
  );
  expect(screen.queryByRole("link", { name: "Director deposit" })).toBeNull();
  fireEvent.click(sheet.getByRole("button", { name: "View entries for Cash at bank" }));
  expect(screen.getByRole("link", { name: "Director deposit" }).getAttribute("href")).toBe(
    "/app/companies/studio/transactions?item=bank%20%2Fone",
  );
  const cashEntries = within(screen.getByRole("table", { name: "View entries for Cash at bank" }));
  expect(cashEntries.getByText("1 Nov 2026")).toBeTruthy();
  expect(cashEntries.getByText("£100.00 GBP").parentElement?.textContent).toBe("+£100.00 GBP");
  fireEvent.click(sheet.getByRole("button", { name: "View entries for Unpaid invoices" }));
  expect(screen.getByRole("link", { name: "INV-001" }).getAttribute("href")).toBe(
    "/app/companies/studio/invoices?invoice=invoice-one",
  );
  fireEvent.click(sheet.getByRole("button", { name: "View entries for Retained profit / loss" }));
  const earningsEntries = within(
    screen.getByRole("table", { name: "View entries for Retained profit / loss" }),
  );
  expect(earningsEntries.getByRole("link", { name: "Hosting" }).getAttribute("href")).toBe(
    "/app/companies/studio/transactions?personalExpense=personal-one",
  );
  expect(earningsEntries.getByText("−£31.00 GBP")).toBeTruthy();
});

it("keeps entries accessible when recorded activity nets to zero", () => {
  show({
    currencies: ["GBP"],
    issues: [],
    lines: [
      {
        account: "receivables",
        amount: money("0"),
        entries: [
          {
            source: { kind: "invoice", id: "one", label: "INV-001", date: "2026-11-01" },
            amount: money("1000"),
          },
          {
            source: {
              kind: "transaction",
              id: "payment",
              label: "Invoice payment",
              date: "2026-11-02",
            },
            amount: money("-1000"),
          },
        ],
      },
    ],
  });
  const toggle = screen.getByRole("button", { name: "View entries for Unpaid invoices" });
  expect(toggle.textContent).toBe("£0.00 GBP");
  expect(
    screen.queryByRole("table", { name: "View entries for Unpaid invoices", hidden: true }),
  ).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("link", { name: "Invoice payment" })).toBeTruthy();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(
    screen.queryByRole("table", { name: "View entries for Unpaid invoices", hidden: true }),
  ).toBeNull();
});

it("shows every missing-evidence reason with currencies and no completed totals", () => {
  show({
    currencies: ["GBP", "EUR"],
    issues: [
      "multiple-currencies",
      "opening-balance",
      "unreviewed",
      "unsupported",
      "statement-gap",
    ],
    lines: [],
  });
  expect(screen.getByText("The balance sheet is not available.")).toBeTruthy();
  expect(screen.getByText("Recorded currencies: GBP, EUR.")).toBeTruthy();
  expect(screen.getAllByRole("listitem")).toHaveLength(5);
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByText(/£0/)).toBeNull();
});

it("shows an empty state without inventing zero balances", () => {
  show({ currencies: [], issues: [], lines: [] });
  expect(screen.getByText("No recorded activity through this date.")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

const cashValuation = {
  currency: "GBP",
  asOf: "2026-11-30",
  total: money("8750"),
  missingCount: 0,
  wallets: [
    {
      id: "eur-wallet",
      provider: "Example bank",
      account: "EUR wallet",
      amount: { currency: "EUR", minorUnits: "10000" },
      observedDate: "2026-11-27",
      converted: money("8750"),
      rate: {
        date: "2026-11-30",
        currency: "EUR",
        baseCurrency: "GBP",
        baseUnitsPerUnit: "0.875",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/",
      },
      issue: null,
    },
  ] as const satisfies [NonNullable<Sheet["cashValuation"]>["wallets"][number]],
} satisfies NonNullable<Sheet["cashValuation"]>;

it("shows imported cash valuation without claiming the incomplete balance sheet is complete", () => {
  show({
    currencies: ["EUR", "GBP"],
    issues: ["multiple-currencies", "unreviewed"],
    lines: [],
    cashValuation: {
      ...cashValuation,
      total: money("7750"),
      wallets: [
        ...cashValuation.wallets,
        {
          ...cashValuation.wallets[0],
          id: "gbp-overdraft",
          account: "GBP overdraft",
          amount: money("-1000"),
          converted: money("-1000"),
          rate: null,
        },
      ],
    },
  });
  expect(screen.getByText("Net bank balance in GBP").closest("tr")?.textContent).toBe(
    "Net bank balance in GBP£77.50 GBP",
  );
  expect(screen.getByText(/Observations may be earlier/).textContent).toContain(
    "The net balance includes overdrafts",
  );
  const disclosure = screen.getByText("Wallet balances and exchange rates", { selector: "span" });
  fireEvent.click(disclosure);
  expect(screen.getByText("EUR wallet")).toBeTruthy();
  expect(screen.getAllByText("27 Nov 2026")).toHaveLength(2);
  expect(screen.getByText("€100.00 EUR")).toBeTruthy();
  expect(screen.getAllByText("−£10.00 GBP")).toHaveLength(2);
  expect(screen.getByRole("link", { name: /30 Nov 2026/ }).getAttribute("href")).toBe(
    "https://www.ecb.europa.eu/stats/eurofxref/",
  );
  expect(screen.getByText(/0.875/)).toBeTruthy();
  expect(screen.getByText("The balance sheet is not available.")).toBeTruthy();
  expect(screen.queryByText("Total assets")).toBeNull();
});

it("withholds the cash subtotal when a wallet cannot be valued while preserving its evidence", () => {
  show({
    currencies: ["EUR"],
    issues: ["opening-balance"],
    lines: [],
    cashValuation: {
      ...cashValuation,
      total: null,
      missingCount: 1,
      wallets: cashValuation.wallets.map((wallet) => ({
        ...wallet,
        converted: null,
        rate: null,
        issue: "missing-rate",
      })),
    },
  });
  expect(screen.getByText("Net bank balance in GBP").closest("tr")?.textContent).toBe(
    "Net bank balance in GBPNot available",
  );
  fireEvent.click(screen.getByText("Wallet balances and exchange rates", { selector: "span" }));
  expect(screen.getByText("€100.00 EUR")).toBeTruthy();
  expect(screen.getAllByText("No exchange rate is available through this date.")).toHaveLength(2);
  expect(screen.queryByText("£0.00 GBP")).toBeNull();
});

it("retains complete foreign-currency balance sheet totals alongside the GBP cash value", () => {
  show({
    currencies: ["EUR"],
    issues: [],
    lines: [
      { account: "cash", amount: { currency: "EUR", minorUnits: "10000" }, entries: [] },
      {
        account: "director-payable",
        amount: { currency: "EUR", minorUnits: "10000" },
        entries: [],
      },
    ],
    cashValuation,
  });
  expect(screen.getByText("Net bank balance in GBP")).toBeTruthy();
  expect(screen.getByText("Total assets").closest("tr")?.textContent).toBe(
    "Total assets€100.00 EUR",
  );
  expect(screen.getByText("Total liabilities and equity").closest("tr")?.textContent).toBe(
    "Total liabilities and equity€100.00 EUR",
  );
});

it("avoids a second cash summary for a complete GBP-only balance sheet", () => {
  show({
    currencies: ["GBP"],
    issues: [],
    lines: [{ account: "cash", amount: money("10000"), entries: [] }],
    cashValuation: {
      ...cashValuation,
      total: money("10000"),
      wallets: cashValuation.wallets.map((wallet) => ({
        ...wallet,
        amount: money("10000"),
        converted: money("10000"),
        rate: null,
      })),
    },
  });
  expect(screen.queryByText("Net bank balance in GBP")).toBeNull();
  expect(screen.getByText("Cash at bank")).toBeTruthy();
});

it("distinguishes missing balances from zero wallets that need no exchange rate", () => {
  const wallet = cashValuation.wallets[0];
  show({
    currencies: ["EUR"],
    issues: ["opening-balance"],
    lines: [],
    cashValuation: {
      ...cashValuation,
      total: null,
      missingCount: 1,
      wallets: [
        {
          ...wallet,
          provider: "revolut",
          amount: { currency: "EUR", minorUnits: "0" },
          converted: money("0"),
          rate: null,
        },
        {
          ...wallet,
          id: "unknown",
          account: "Unknown balance",
          amount: null,
          converted: null,
          rate: null,
          issue: "ambiguous-balance",
        },
      ],
    },
  });
  fireEvent.click(screen.getByText("Wallet balances and exchange rates", { selector: "span" }));
  expect(screen.getByText("Revolut Business")).toBeTruthy();
  expect(screen.getByText("No exchange rate needed for a zero balance")).toBeTruthy();
  expect(
    screen.getByText("The imported statements contain conflicting wallet balances."),
  ).toBeTruthy();
  expect(screen.queryByText("No exchange rate is available through this date.")).toBeNull();
});
