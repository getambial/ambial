// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { TransactionsScreen } from "./transactions-screen";

const boundary = vi.hoisted(() => ({ single: vi.fn(), batch: vi.fn(), refresh: vi.fn() }));
vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  recordPersonalExpenseAction: vi.fn(),
  attachPersonalReceiptAction: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  approveExpenseAction: boundary.single,
  approveExpensesAction: boundary.batch,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => window.location.pathname,
  useRouter: () => ({ refresh: boundary.refresh }),
}));

const fee: ImportedStatementRow = {
  id: "fee",
  transactionId: "bank-fee",
  evidenceHash: "fee-evidence",
  rowNumber: 2,
  provider: "revolut",
  account: "Main",
  type: "FEE",
  completedDate: "2026-11-03",
  description: "Monthly account fee",
  reference: "",
  amount: { currency: "GBP", minorUnits: "-500" },
  paymentAmount: { currency: "GBP", minorUnits: "-500" },
  originalAmount: { currency: "GBP", minorUnits: "-500" },
  fee: { currency: "GBP", minorUnits: "0" },
  balance: { currency: "GBP", minorUnits: "9500" },
  exchangeRate: null,
  importedAt: "2026-11-04",
  expenseCategory: null,
  expenseCategoryName: null,
  expenseDescription: null,
  expenseAmount: { currency: "GBP", minorUnits: "500" },
  reviewable: true,
};
const company = { id: "studio", name: "Example Studio" };
const categories = [{ id: "bank-fees", name: "Bank fees" }];
function ui(rows = [fee]) {
  return (
    <ShellProvider value={{ company, companies: [company], email: "studio@example.test" }}>
      <TransactionsScreen companyId={company.id} transactions={rows} categories={categories} />
    </ShellProvider>
  );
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
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("requires review of the standalone fee amount and category before approving the exact evidence", async () => {
  window.history.replaceState(null, "", "/app/companies/studio/transactions?view=review&item=fee");
  boundary.single.mockResolvedValue({ success: true });
  render(ui());
  fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "bank-fees" } });
  fireEvent.change(screen.getByLabelText("Description (optional)"), {
    target: { value: "Monthly banking" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review expense" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("Approve expense for Example Studio?")).toBeTruthy();
  expect(dialog.getAllByText("£5.00 GBP")).toHaveLength(2);
  expect(dialog.getByText("Bank fees")).toBeTruthy();
  const approve = dialog.getByRole("button", { name: "Approve expense" });
  expect(approve.hasAttribute("disabled")).toBe(true);
  expect(boundary.single).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(approve);
  await vi.waitFor(() =>
    expect(boundary.single).toHaveBeenCalledExactlyOnceWith("studio", {
      transactionId: "fee",
      evidenceHash: "fee-evidence",
      category: "bank-fees",
      categoryName: "Bank fees",
      expenseDescription: "Monthly banking",
    }),
  );
});

it("includes standalone fees in a mixed selection with exact per-currency totals", async () => {
  window.history.replaceState(null, "", "/app/companies/studio/transactions?view=review");
  const card: ImportedStatementRow = {
    ...fee,
    id: "card",
    transactionId: "bank-card",
    evidenceHash: "card-evidence",
    type: "CARD_PAYMENT",
    description: "Hosting",
    amount: { currency: "EUR", minorUnits: "-1050" },
    expenseAmount: { currency: "EUR", minorUnits: "1050" },
  };
  boundary.batch.mockResolvedValue({ success: true });
  render(ui([fee, card]));
  fireEvent.click(screen.getByRole("checkbox", { name: /Select all 2 matching payments/ }));
  fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "bank-fees" } });
  fireEvent.click(screen.getByRole("button", { name: "Review 2 expenses" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("£5.00 GBP")).toBeTruthy();
  expect(dialog.getByText("€10.50 EUR")).toBeTruthy();
  expect(boundary.batch).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Record 2 expenses" }));
  await vi.waitFor(() =>
    expect(boundary.batch).toHaveBeenCalledExactlyOnceWith("studio", {
      approvalId: expect.any(String),
      category: "bank-fees",
      categoryName: "Bank fees",
      expenseDescription: undefined,
      transactions: [
        { transactionId: "fee", evidenceHash: "fee-evidence" },
        { transactionId: "card", evidenceHash: "card-evidence" },
      ],
    }),
  );
});
