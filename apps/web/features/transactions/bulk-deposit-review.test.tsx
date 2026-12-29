// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { TransactionTable } from "./transaction-table";

const { record, refresh } = vi.hoisted(() => ({ record: vi.fn(), refresh: vi.fn() }));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  recordDirectorLoansAction: record,
  approveExpensesAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

function deposit(id: string, currency: "GBP" | "EUR" = "GBP"): ImportedStatementRow {
  const amount = { currency, minorUnits: "12001" };
  return {
    id,
    transactionId: id,
    evidenceHash: `hash-${id}`,
    rowNumber: 1,
    provider: "revolut",
    account: "Main",
    type: "TOPUP",
    completedDate: "2026-10-10",
    description: `Deposit ${id}`,
    reference: "",
    amount,
    paymentAmount: amount,
    originalAmount: amount,
    fee: { currency, minorUnits: "0" },
    balance: amount,
    exchangeRate: null,
    importedAt: "2026-10-11",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: null,
    reviewable: false,
    paymentEligible: true,
  };
}
const company = {
  id: "studio",
  name: "Example Studio",
  businessProfile: { countryCode: "GB", businessType: "limited-company" },
} as const;
function table(rows: ImportedStatementRow[], review = true, onRecorded = vi.fn()) {
  return (
    <ShellProvider value={{ company, companies: [company], email: "test@example.test" }}>
      <TransactionTable
        rows={rows}
        review={review}
        hrefFor={(row) => `/transactions?item=${row.id}`}
        dismissDetail={vi.fn()}
        categories={[]}
        onRecorded={vi.fn()}
        onDepositsRecorded={onRecorded}
      />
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
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("selects deposits separately from expenses and keeps row toggling and currency totals", () => {
  const expense = {
    ...deposit("expense"),
    paymentEligible: false,
    reviewable: true,
    expenseAmount: { currency: "GBP", minorUnits: "12001" },
  } satisfies ImportedStatementRow;
  render(table([deposit("one"), deposit("two", "EUR"), expense]));
  fireEvent.click(screen.getByRole("checkbox", { name: /Select all 2 matching deposits/ }));
  expect(
    (
      screen.getByRole("checkbox", {
        name: /Select all 1 matching expense payment/,
      }) as HTMLInputElement
    ).disabled,
  ).toBe(true);
  expect(
    (screen.getByRole("checkbox", { name: /Select Deposit expense,/ }) as HTMLInputElement)
      .disabled,
  ).toBe(true);
  const panel = within(screen.getByRole("region", { name: "2 deposits selected" }));
  expect(panel.getAllByText("£120.01 GBP")).toHaveLength(2);
  expect(panel.getAllByText("€120.01 EUR")).toHaveLength(2);
  fireEvent.click(screen.getByText("Deposit two"));
  expect(screen.getByRole("region", { name: "1 deposit selected" })).toBeTruthy();
});

it("requires a source and consent, submits evidence, and reports success in All transactions", async () => {
  record.mockResolvedValue({ success: true });
  const recorded = vi.fn();
  render(table([deposit("one"), deposit("two", "EUR")], false, recorded));
  expect(screen.getByRole("link", { name: "Deposit one" })).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: /Select all 2 matching deposits/ }));
  const review = screen.getByRole("button", { name: "Review 2 deposits" }) as HTMLButtonElement;
  expect(review.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Where did these deposits come from?"), {
    target: { value: "personal" },
  });
  fireEvent.click(review);
  const dialog = within(screen.getByRole("dialog"));
  const submit = dialog.getByRole("button", { name: "Record 2 deposits" }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(record).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(submit);
  await screen.findByRole("link", { name: "Deposit one" });
  expect(record).toHaveBeenCalledWith(company.id, [
    { transactionId: "one", evidenceHash: "hash-one" },
    { transactionId: "two", evidenceHash: "hash-two" },
  ]);
  expect(recorded).toHaveBeenCalledWith(2);
});

it("blocks a stale confirmation and reloads the selection", async () => {
  record.mockResolvedValue({ error: "The deposit changed.", stale: true });
  render(table([deposit("one")]));
  fireEvent.click(screen.getByRole("checkbox", { name: /Select all 1 matching deposit/ }));
  fireEvent.change(screen.getByLabelText("Where did these deposits come from?"), {
    target: { value: "personal" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review 1 deposit" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Record 1 deposit" }));
  await dialog.findByText("The deposit changed.");
  expect(dialog.queryByRole("button", { name: "Record 1 deposit" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Reload transactions" }));
  expect(refresh).toHaveBeenCalled();
  expect(screen.getByRole("link", { name: "Deposit one" })).toBeTruthy();
});

it("retains the exact deposit confirmation for an uncertain-result retry", async () => {
  record
    .mockRejectedValueOnce(new Error("Connection interrupted"))
    .mockResolvedValueOnce({ success: true });
  render(table([deposit("one")]));
  fireEvent.click(screen.getByRole("checkbox", { name: /Select all 1 matching deposit/ }));
  fireEvent.change(screen.getByLabelText("Where did these deposits come from?"), {
    target: { value: "personal" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review 1 deposit" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Record 1 deposit" }));
  await dialog.findByText(/could not be confirmed/);
  fireEvent.click(dialog.getByRole("button", { name: "Record 1 deposit" }));
  await screen.findByRole("link", { name: "Deposit one" });
  expect(record.mock.calls).toHaveLength(2);
  expect(record.mock.calls[0]).toEqual(record.mock.calls[1]);
});
