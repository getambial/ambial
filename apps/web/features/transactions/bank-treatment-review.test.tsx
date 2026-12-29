// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { TransactionsScreen } from "./transactions-screen";

const mocks = vi.hoisted(() => ({
  recordTreatment: vi.fn(),
  reverseTreatment: vi.fn(),
  reverseExpense: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  recordPersonalExpenseAction: vi.fn(),
  attachPersonalReceiptAction: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  approveExpensesAction: vi.fn(),
  approveExpenseAction: vi.fn(),
  recordBankTreatmentAction: mocks.recordTreatment,
  reverseBankTreatmentAction: mocks.reverseTreatment,
  reverseBankExpenseAction: mocks.reverseExpense,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => window.location.pathname,
  useRouter: () => ({ refresh: mocks.refresh }),
}));

const company = {
  id: "studio",
  name: "North Street Studio Ltd",
  businessProfile: { countryCode: "GB", businessType: "limited-company" } as const,
};
const categories = [{ id: "subscriptions", name: "Subscriptions" }];

function baseRow(patch: Partial<ImportedStatementRow>): ImportedStatementRow {
  const amount = patch.amount ?? { currency: "GBP", minorUnits: "-15000" };
  return {
    id: "tx-1",
    transactionId: "tx-1",
    evidenceHash: "hash-1",
    rowNumber: 2,
    provider: "revolut",
    account: "Main",
    type: "TRANSFER",
    completedDate: "2026-11-10",
    description: "Transfer",
    reference: "",
    amount,
    paymentAmount: amount,
    originalAmount: amount,
    fee: { currency: "GBP", minorUnits: "0" },
    balance: { currency: "GBP", minorUnits: "50000" },
    exchangeRate: null,
    importedAt: "2026-11-11",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: null,
    reviewable: false,
    ...patch,
  };
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  vi.resetAllMocks();
});

it("classifies a card refund as an expense refund with quick category selection", async () => {
  mocks.recordTreatment.mockResolvedValue({ success: true });
  window.history.replaceState(
    null,
    "",
    "/app/companies/studio/transactions?view=review&item=tx-ref",
  );
  const refundRow = baseRow({
    id: "tx-ref",
    type: "CARD_REFUND",
    description: "Hosting refund",
    amount: { currency: "GBP", minorUnits: "2500" },
    eligibleTreatments: ["expense-refund", "other-income"],
  });
  render(
    <ShellProvider value={{ company, companies: [company], email: "founder@example.test" }}>
      <TransactionsScreen
        companyId={company.id}
        transactions={[refundRow]}
        categories={categories}
      />
    </ShellProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Subscriptions" }));
  fireEvent.click(screen.getByRole("button", { name: "Review expense refund" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm classification" }));
  await screen.findByText("All transactions in this view have been reviewed.");
  expect(mocks.recordTreatment).toHaveBeenCalledWith(
    "studio",
    expect.objectContaining({
      transactionId: "tx-ref",
      kind: "expense-refund",
      category: "subscriptions",
      categoryName: "Subscriptions",
    }),
  );
});

it("classifies an outgoing bank transfer as a UK Ltd dividend", async () => {
  mocks.recordTreatment.mockResolvedValue({ success: true });
  window.history.replaceState(
    null,
    "",
    "/app/companies/studio/transactions?view=review&item=tx-div",
  );
  const transfer = baseRow({
    id: "tx-div",
    type: "TRANSFER",
    description: "Founder dividend",
    amount: { currency: "GBP", minorUnits: "-50000" },
    expenseAmount: { currency: "GBP", minorUnits: "50000" },
    reviewable: true,
    eligibleTreatments: ["dividend", "tax-payment"],
  });
  render(
    <ShellProvider value={{ company, companies: [company], email: "founder@example.test" }}>
      <TransactionsScreen
        companyId={company.id}
        transactions={[transfer]}
        categories={categories}
      />
    </ShellProvider>,
  );
  fireEvent.change(screen.getByLabelText("What was this payment for?"), {
    target: { value: "dividend" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review dividend" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/Dividends are not a profit and loss expense/)).toBeTruthy();
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm classification" }));
  await screen.findByText("All transactions in this view have been reviewed.");
  expect(mocks.recordTreatment).toHaveBeenCalledWith(
    "studio",
    expect.objectContaining({
      transactionId: "tx-div",
      kind: "dividend",
    }),
  );
});

it("reverses an approved bank expense with a required reason", async () => {
  mocks.reverseExpense.mockResolvedValue({ success: true });
  window.history.replaceState(null, "", "/app/companies/studio/transactions?item=tx-exp");
  const approved = baseRow({
    id: "tx-exp",
    type: "CARD_PAYMENT",
    description: "Software charge",
    amount: { currency: "GBP", minorUnits: "-2000" },
    expenseAmount: { currency: "GBP", minorUnits: "2000" },
    expenseCategory: "subscriptions",
    expenseCategoryName: "Subscriptions",
  });
  render(
    <ShellProvider value={{ company, companies: [company], email: "founder@example.test" }}>
      <TransactionsScreen
        companyId={company.id}
        transactions={[approved]}
        categories={categories}
      />
    </ShellProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Reverse classification" }));
  const dialog = within(await screen.findByRole("dialog"));
  const confirmBtn = dialog.getByRole("button", {
    name: "Reverse classification",
  }) as HTMLButtonElement;
  expect(confirmBtn.disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText("Reason for reversal"), {
    target: { value: "Was actually a dividend payment" },
  });
  expect(confirmBtn.disabled).toBe(false);
  fireEvent.click(confirmBtn);
  await vi.waitFor(() =>
    expect(mocks.reverseExpense).toHaveBeenCalledWith("studio", {
      transactionId: "tx-exp",
      evidenceHash: "hash-1",
      reason: "Was actually a dividend payment",
    }),
  );
});
