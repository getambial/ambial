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
async function openRepaymentDialog() {
  chooseRepayment();
  const dialog = within(await screen.findByRole("dialog"));
  await waitFor(() => expect(boundary.preview).toHaveBeenCalled());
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

it("fetches repayment preview lazily, gates submission on consent, and resets consent on cancel", async () => {
  render(ui());
  expect(boundary.preview).not.toHaveBeenCalled();
  const first = await openRepaymentDialog();
  await first.findByRole("checkbox");
  expect(boundary.preview).toHaveBeenCalledExactlyOnceWith("studio", {
    transactionId: outgoing.id,
    evidenceHash: outgoing.evidenceHash,
  });

  fireEvent.click(first.getByRole("checkbox"));
  fireEvent.click(first.getByRole("button", { name: "Keep reviewing" }));
  expect(boundary.record).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Review repayment" }));
  const dialog = within(await screen.findByRole("dialog"));
  const checkbox = (await dialog.findByRole("checkbox")) as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  const confirm = dialog.getByRole("button", { name: "Confirm repayment" }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.click(confirm);
  expect(boundary.record).not.toHaveBeenCalled();

  fireEvent.click(checkbox);
  fireEvent.click(confirm);
  await waitFor(() => expect(boundary.record).toHaveBeenCalledOnce());
  expect(boundary.record).toHaveBeenCalledWith("studio", {
    transactionId: outgoing.id,
    evidenceHash: outgoing.evidenceHash,
    expectedBefore: preview.before,
  });
  expect(screen.queryByRole("button", { name: "Review repayment" })).toBeNull();
  expect(boundary.refresh).toHaveBeenCalled();
});

it.each(["-1000", "8000"])(
  "blocks ineligible repayments regardless of post-payment balance (%s)",
  async (after) => {
    boundary.preview.mockResolvedValue({
      data: { ...preview, eligible: false, after: { ...preview.after, minorUnits: after } },
    });
    render(ui());
    const dialog = await openRepaymentDialog();
    await dialog.findByRole("status");
    expect(dialog.queryByRole("checkbox")).toBeNull();
    expect(dialog.queryByRole("button", { name: "Confirm repayment" })).toBeNull();
    expect(boundary.record).not.toHaveBeenCalled();
  },
);

it("retries failed preview and retries interrupted confirmation with identical expectedBefore", async () => {
  boundary.preview.mockRejectedValueOnce(new Error("network"));
  boundary.record.mockRejectedValueOnce(new Error("network"));
  render(ui());
  chooseRepayment();
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(await dialog.findByRole("button", { name: "Retry loading repayment" }));
  await dialog.findByRole("checkbox");
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm repayment" }));
  await dialog.findByRole("alert");
  const retry = dialog.getByRole("button", { name: "Confirm repayment" });
  await waitFor(() => expect(retry).toHaveProperty("disabled", false));
  fireEvent.click(retry);
  await waitFor(() => expect(boundary.record).toHaveBeenCalledTimes(2));
  expect(boundary.record.mock.calls[0]).toEqual(boundary.record.mock.calls[1]);
});

it("requires reload and fresh preview when reviewed balance becomes stale", async () => {
  boundary.record.mockResolvedValueOnce({ error: "stale", stale: true });
  render(ui());
  const dialog = await openRepaymentDialog();
  await dialog.findByRole("checkbox");
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm repayment" }));
  await dialog.findByRole("alert");
  expect((dialog.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect(dialog.queryByRole("button", { name: "Confirm repayment" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Reload transaction" }));
  expect(boundary.refresh).toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Review repayment" }));
  const reopened = within(await screen.findByRole("dialog"));
  expect(((await reopened.findByRole("checkbox")) as HTMLInputElement).checked).toBe(false);
  expect(boundary.preview).toHaveBeenCalledTimes(2);
});

it("offers repayments only for eligible transactions on confirmed UK limited companies", () => {
  const page = render(ui(outgoing, false));
  expect(screen.queryByLabelText("What was this payment for?")).toBeNull();
  page.rerender(ui({ ...outgoing, repaymentEligible: false }));
  expect(screen.queryByLabelText("What was this payment for?")).toBeNull();
  expect(boundary.preview).not.toHaveBeenCalled();
  expect(boundary.record).not.toHaveBeenCalled();
});
