// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { TransactionsScreen } from "./transactions-screen";

const { approve, refresh } = vi.hoisted(() => ({ approve: vi.fn(), refresh: vi.fn() }));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  approveExpensesAction: approve,
  approveExpenseAction: vi.fn(),
  recordDirectorLoansAction: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  recordPersonalExpenseAction: vi.fn(),
  attachPersonalReceiptAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => window.location.pathname,
  useRouter: () => ({ refresh }),
}));

const company = {
  id: "studio",
  name: "Example Studio",
  businessProfile: { countryCode: "GB", businessType: "limited-company" },
} as const;
const categories = [{ id: "hosting", name: "Hosting" }];
const route = "/app/companies/studio/transactions";
const period = { from: "2026-10-01", to: "2026-10-31" };
const returnTo =
  "/app/companies/studio/reports/profit-and-loss?from=2026-10-01&to=2026-10-31&currency=EUR&wallet=Main&category=hosting#expenses";

function payment(id: string, completedDate = "2026-10-01"): ImportedStatementRow {
  const amount = { currency: "GBP", minorUnits: "-201" } as const;
  return {
    id,
    transactionId: id,
    evidenceHash: `hash-${id}`,
    rowNumber: 2,
    provider: "revolut",
    account: "Main",
    type: "CARD_PAYMENT",
    completedDate,
    description: id,
    reference: "",
    amount,
    paymentAmount: amount,
    originalAmount: amount,
    fee: { currency: "GBP", minorUnits: "0" },
    balance: { currency: "GBP", minorUnits: "150000" },
    exchangeRate: null,
    importedAt: "2026-11-01",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: { currency: "GBP", minorUnits: "201" },
    reviewable: true,
  };
}

function review(rows: ImportedStatementRow[]) {
  return (
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <TransactionsScreen companyId={company.id} transactions={rows} categories={categories} />
    </ShellProvider>
  );
}

function openScope(extra: Record<string, string> = {}) {
  const query = new URLSearchParams({
    view: "review",
    ...period,
    reviewScope: "report",
    returnTo,
    ...extra,
  });
  window.history.replaceState(null, "", `${route}?${query}`);
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the report queue and bulk approval within both inclusive dates across wallets and currencies", async () => {
  openScope();
  const outgoing = payment("Hosting at start");
  const incoming: ImportedStatementRow = {
    ...payment("Customer payment at end", period.to),
    type: "TOPUP",
    account: "EUR savings",
    amount: { currency: "EUR", minorUnits: "5000" },
    reviewable: false,
    expenseAmount: null,
    paymentEligible: true,
  };
  const otherRows = [
    payment("Before period", "2026-09-30"),
    payment("After period", "2026-11-01"),
    { ...payment("Approved"), expenseCategory: "hosting", reviewable: false },
    { ...payment("Exchange"), type: "EXCHANGE", reviewable: false, expenseAmount: null },
    { ...payment("Loan"), directorLoan: true, reviewable: false, expenseAmount: null },
    {
      ...payment("Repayment"),
      directorLoanRepayment: true,
      reviewable: false,
      expenseAmount: null,
    },
    {
      ...incoming,
      id: "matched",
      description: "Matched",
      paymentEligible: false,
      matchedInvoice: { id: "invoice", number: "1" },
    },
  ];
  const ui = render(review([outgoing, incoming, ...otherRows]));
  expect(screen.getByRole("tab", { name: "To review (2)" })).toBeTruthy();
  expect(screen.getByRole("table").querySelectorAll("tbody tr")).toHaveLength(2);
  expect(screen.getByText("Transactions from 1 Oct 2026 to 31 Oct 2026")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Back to report" }).getAttribute("href")).toBe(returnTo);
  const selectedHref = screen
    .getByRole("link", { name: outgoing.description })
    .getAttribute("href");
  const selectedParams = new URL(selectedHref ?? "", "https://ambial.test").searchParams;
  expect(selectedParams.get("from")).toBe(period.from);
  expect(selectedParams.get("to")).toBe(period.to);
  expect(selectedParams.get("returnTo")).toBe(returnTo);

  fireEvent.click(screen.getByRole("checkbox", { name: "Select all 1 matching deposit" }));
  expect(screen.getByRole("region", { name: "1 deposit selected" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all 1 matching expense payment" }));
  fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "hosting" } });
  fireEvent.click(screen.getByRole("button", { name: "Review 1 expense" }));
  const dialog = within(await screen.findByRole("dialog"));
  approve.mockResolvedValue({ success: true });
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Record 1 expense" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(approve).toHaveBeenCalledWith(
    company.id,
    expect.objectContaining({
      transactions: [{ transactionId: outgoing.id, evidenceHash: outgoing.evidenceHash }],
    }),
  );
  expect(new URLSearchParams(window.location.search).get("returnTo")).toBe(returnTo);

  ui.rerender(
    review([
      { ...outgoing, reviewable: false, expenseCategory: "hosting" },
      { ...incoming, paymentEligible: false, matchedInvoice: { id: "invoice", number: "1" } },
      ...otherRows,
    ]),
  );
  expect(screen.getByText("No transactions to review")).toBeTruthy();
  expect(screen.getByRole("tab", { name: "To review (0)" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Back to report" }).getAttribute("href")).toBe(returnTo);
});

it("resets bulk selection when dates change and retains the report scope when filtering", () => {
  openScope();
  const rows = [payment("First day"), payment("Last day", period.to)];
  const ui = render(review(rows));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all 2 matching payments" }));
  openScope({ from: period.to });
  ui.rerender(review(rows));
  expect(screen.queryByRole("region", { name: "2 payments selected" })).toBeNull();
  expect(screen.getByRole("table").querySelectorAll("tbody tr")).toHaveLength(1);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Last" } });
  const query = new URLSearchParams(window.location.search);
  expect(query.get("from")).toBe(period.to);
  expect(query.get("to")).toBe(period.to);
  expect(query.get("reviewScope")).toBe("report");
  expect(query.get("returnTo")).toBe(returnTo);
  expect(query.get("q")).toBe("Last");
});

it("does not expose the whole book or a return destination for an invalid report period", () => {
  openScope({ from: "2026-02-30", to: "2026-03-31", returnTo: "https://example.test" });
  render(review([payment("Outside invalid period")]));
  expect(screen.getByText("Report period unavailable")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("link", { name: "Back to report" })).toBeNull();
});
