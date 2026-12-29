// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DirectorLoanRepaymentPreview } from "@/lib/loan-repayments";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { TransactionsScreen } from "./transactions-screen";

const boundary = vi.hoisted(() => ({
  preview: vi.fn(),
  record: vi.fn(),
  expense: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  recordPersonalExpenseAction: vi.fn(),
  attachPersonalReceiptAction: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  previewDirectorLoanRepaymentAction: boundary.preview,
  recordDirectorLoanRepaymentAction: boundary.record,
  approveExpenseAction: boundary.expense,
  approveExpensesAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => window.location.pathname,
  useRouter: () => ({ refresh: boundary.refresh }),
}));
const amount = { currency: "GBP", minorUnits: "-4000" } as const;
const outgoing: ImportedStatementRow = {
  id: "repayment",
  transactionId: "bank-repayment",
  evidenceHash: "repayment-evidence",
  rowNumber: 2,
  provider: "revolut",
  account: "Main",
  type: "TRANSFER",
  completedDate: "2026-11-03",
  description: "Payment to founder",
  reference: "Repayment",
  amount,
  paymentAmount: amount,
  originalAmount: amount,
  fee: { ...amount, minorUnits: "0" },
  balance: { ...amount, minorUnits: "2000" },
  exchangeRate: null,
  importedAt: "2026-11-04",
  expenseCategory: null,
  expenseCategoryName: null,
  expenseDescription: null,
  expenseAmount: null,
  reviewable: false,
  repaymentEligible: true,
};
const preview: DirectorLoanRepaymentPreview = {
  before: { currency: "GBP", minorUnits: "12000" },
  repayment: { currency: "GBP", minorUnits: "4000" },
  after: { currency: "GBP", minorUnits: "8000" },
  eligible: true,
};
const company = { id: "studio", name: "Example Studio" };
function ui(row = outgoing, confirmed = true) {
  return (
    <ShellProvider
      value={{
        company: {
          ...company,
          businessProfile: confirmed
            ? { countryCode: "GB", businessType: "limited-company" }
            : null,
        },
        companies: [company],
        email: "founder@example.test",
      }}
    >
      <TransactionsScreen
        companyId={company.id}
        transactions={[row]}
        categories={[{ id: "software", name: "Software" }]}
      />
    </ShellProvider>
  );
}
function chooseRepayment() {
  fireEvent.change(screen.getByLabelText("What was this payment for?"), {
    target: { value: "repayment" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review repayment" }));
}
async function review() {
  chooseRepayment();
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText("Owed to you before");
  return dialog;
}
beforeEach(() => {
  window.history.replaceState(null, "", "/app/companies/studio/transactions?item=repayment");
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  boundary.preview.mockResolvedValue({ data: preview });
  boundary.record.mockResolvedValue({ success: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("reviews the exact repayment and balance before explicit approval, then shows its saved status", async () => {
  const page = render(ui());
  expect(boundary.preview).not.toHaveBeenCalled();
  const dialog = await review();
  expect(boundary.preview).toHaveBeenCalledExactlyOnceWith("studio", {
    transactionId: outgoing.id,
    evidenceHash: outgoing.evidenceHash,
  });
  expect(dialog.getByText("£120.00 GBP")).toBeTruthy();
  expect(dialog.getByText("£40.00 GBP")).toBeTruthy();
  expect(dialog.getByText("£80.00 GBP")).toBeTruthy();
  const confirm = dialog.getByRole("button", { name: "Confirm repayment" });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(confirm);
  expect(boundary.record).not.toHaveBeenCalled();
  fireEvent.click(
    dialog.getByRole("checkbox", { name: /approve the repayment and balances shown above/ }),
  );
  fireEvent.click(confirm);
  await screen.findByText("Loan repayment recorded");
  expect(boundary.record).toHaveBeenCalledExactlyOnceWith("studio", {
    transactionId: outgoing.id,
    evidenceHash: outgoing.evidenceHash,
    expectedBefore: preview.before,
  });
  expect(screen.queryByRole("button", { name: "Review repayment" })).toBeNull();
  expect(screen.queryByLabelText("What was this payment for?")).toBeNull();
  expect(boundary.refresh).toHaveBeenCalled();
  page.rerender(ui({ ...outgoing, repaymentEligible: false, directorLoanRepayment: true }));
  expect(
    within(screen.getByRole("row", { name: /Payment to founder/ })).getAllByText("Loan repayment")
      .length,
  ).toBeGreaterThan(0);
});

it("records nothing on cancellation and requires confirmation again on reopening", async () => {
  render(ui());
  const dialog = await review();
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Keep reviewing" }));
  expect(boundary.record).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Review repayment" }));
  const reopened = within(await screen.findByRole("dialog"));
  await reopened.findByRole("checkbox");
  expect((reopened.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
});

it.each(["-1000", "8000"])(
  "blocks an ineligible repayment even when the displayed balance after is %s",
  async (after) => {
    boundary.preview.mockResolvedValue({
      data: { ...preview, eligible: false, after: { ...preview.after, minorUnits: after } },
    });
    render(ui());
    const dialog = await review();
    expect(dialog.getByText("Repayment cannot be recorded")).toBeTruthy();
    expect(dialog.getByText(/later recorded repayment/)).toBeTruthy();
    expect(dialog.queryByRole("checkbox")).toBeNull();
    expect(dialog.queryByRole("button", { name: "Confirm repayment" })).toBeNull();
    expect(boundary.record).not.toHaveBeenCalled();
  },
);

it("allows loading retry and retries uncertain confirmation with the same reviewed evidence and balance", async () => {
  boundary.preview.mockRejectedValueOnce(new Error("network"));
  boundary.record.mockRejectedValueOnce(new Error("network"));
  render(ui());
  chooseRepayment();
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(await dialog.findByRole("button", { name: "Retry loading repayment" }));
  await dialog.findByRole("checkbox");
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm repayment" }));
  await dialog.findByText(/Retry this confirmation/);
  const retry = dialog.getByRole("button", { name: "Confirm repayment" });
  await waitFor(() => expect(retry).toHaveProperty("disabled", false));
  fireEvent.click(retry);
  await screen.findByText("Loan repayment recorded");
  expect(boundary.record.mock.calls[0]).toEqual(boundary.record.mock.calls[1]);
});

it("requires reload and renewed confirmation when the reviewed balance becomes stale", async () => {
  boundary.record.mockResolvedValueOnce({
    error: "The balance changed. Review it again.",
    stale: true,
  });
  render(ui());
  const dialog = await review();
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm repayment" }));
  await dialog.findByText("The balance changed. Review it again.");
  expect((dialog.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect(dialog.queryByRole("button", { name: "Confirm repayment" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Reload transaction" }));
  expect(boundary.refresh).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Review repayment" }));
  const reopened = within(await screen.findByRole("dialog"));
  await reopened.findByRole("checkbox");
  expect((reopened.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect(boundary.preview).toHaveBeenCalledTimes(2);
});

it("keeps single expense review available for eligible card payments", async () => {
  render(
    ui({ ...outgoing, type: "CARD_PAYMENT", reviewable: true, expenseAmount: preview.repayment }),
  );
  expect(screen.getByLabelText("Expense category")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "software" } });
  expect(
    (screen.getByRole("button", { name: "Review expense" }) as HTMLButtonElement).disabled,
  ).toBe(false);
  const dialog = await review();
  expect(dialog.getByText("Owed to you after")).toBeTruthy();
  expect(boundary.expense).not.toHaveBeenCalled();
});

it("offers repayments only for eligible transactions and a confirmed UK limited company", () => {
  const page = render(ui(outgoing, false));
  expect(screen.queryByLabelText("What was this payment for?")).toBeNull();
  page.rerender(ui({ ...outgoing, repaymentEligible: false }));
  expect(screen.queryByLabelText("What was this payment for?")).toBeNull();
  expect(boundary.preview).not.toHaveBeenCalled();
  expect(boundary.record).not.toHaveBeenCalled();
});

it("shows a saved repayment without offering another treatment", () => {
  render(ui({ ...outgoing, directorLoanRepayment: true, repaymentEligible: false }));
  expect(screen.getByText("Loan repayment recorded")).toBeTruthy();
  expect(screen.queryByLabelText("What was this payment for?")).toBeNull();
  expect(boundary.preview).not.toHaveBeenCalled();
});
