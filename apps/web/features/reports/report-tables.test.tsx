// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShellProvider } from "@/features/shell/shell-context";
import type { CompanyReport } from "@/lib/reports";
import { DirectorLoans } from "./report-tables";
import { ProfitAndLoss } from "./profit-and-loss";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/app/companies/studio/reports",
  useSearchParams: () => new URLSearchParams(),
}));
afterEach(cleanup);

it("opens each expense source and distinguishes personal spending from cash lent and repaid", () => {
  const money = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
  const company = { id: "studio", name: "Example Studio" };
  const report: CompanyReport = {
    period: { from: "2026-11-01", to: "2026-11-30" },
    performance: [
      { currency: "GBP", income: money("0"), expenses: money("3400"), profit: money("-3400") },
    ],
    directorLoanTotals: [
      {
        lent: money("10000"),
        paidPersonally: money("2400"),
        repaid: money("2400"),
        owed: money("10000"),
      },
    ],
    bankStatements: [],
    approvedTransactions: [
      {
        transactionId: "bank-entry",
        description: "Bank purchase",
        date: "2026-11-04",
        category: "software",
        categoryName: "Software",
        amount: money("1000"),
      },
      {
        transactionId: "personal-entry",
        personalExpenseId: "personal-entry",
        description: "Hosting",
        expenseDescription: "Company hosting",
        date: "2026-11-03",
        category: "software",
        categoryName: "Software",
        amount: money("2400"),
      },
    ],
    pendingReviewCount: 0,
    balanceSheet: { currencies: [], issues: [], lines: [] },
  };
  render(
    <ShellProvider value={{ company, companies: [company], email: "founder@example.test" }}>
      <ProfitAndLoss
        {...report}
        valuation={null}
        category="software"
        spending={[{ categoryId: "software", categoryName: "Software", amount: money("3400") }]}
        issuedInvoices={[
          { id: "invoice-1", number: "INV-001", date: "2026-11-20", amount: money("9000") },
        ]}
      />
      <DirectorLoans rows={report.directorLoanTotals} />
    </ShellProvider>,
  );
  expect(screen.getByRole("link", { name: "INV-001" }).getAttribute("href")).toBe(
    "/app/companies/studio/invoices?invoice=invoice-1",
  );
  expect(screen.getByRole("link", { name: "Company hosting" }).getAttribute("href")).toBe(
    "/app/companies/studio/transactions?personalExpense=personal-entry",
  );
  expect(screen.getByRole("link", { name: "Bank purchase" }).getAttribute("href")).toBe(
    "/app/companies/studio/transactions?item=bank-entry",
  );
  const funding = within(screen.getByRole("table", { name: "Director loans" }));
  expect(funding.getByRole("columnheader", { name: "Paid personally" })).toBeTruthy();
  expect(funding.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
    "GBP",
    "£100.00 GBP",
    "£24.00 GBP",
    "£24.00 GBP",
    "£100.00 GBP",
    "£0.00 GBP",
  ]);
});

it("shows a positive overpaid amount alongside amounts still owed to other directors", () => {
  const money = (minorUnits: string) => ({ currency: "GBP" as const, minorUnits });
  const company = { id: "studio", name: "Example Studio" };
  const report: CompanyReport = {
    period: { from: "2026-11-01", to: "2026-11-30" },
    performance: [],
    directorLoanTotals: [
      {
        lent: money("0"),
        paidPersonally: money("4800"),
        repaid: money("4800"),
        owed: money("2400"),
        overpaid: money("2400"),
      },
    ],
    bankStatements: [],
    approvedTransactions: [],
    pendingReviewCount: 0,
    balanceSheet: { currencies: [], issues: [], lines: [] },
  };
  render(
    <ShellProvider value={{ company, companies: [company], email: "founder@example.test" }}>
      <DirectorLoans rows={report.directorLoanTotals} />
    </ShellProvider>,
  );
  const funding = within(screen.getByRole("table", { name: "Director loans" }));
  expect(funding.getByRole("columnheader", { name: "Overpaid" })).toBeTruthy();
  expect(funding.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
    "GBP",
    "£0.00 GBP",
    "£48.00 GBP",
    "£48.00 GBP",
    "£24.00 GBP",
    "£24.00 GBP",
  ]);
});
