// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PaymentCandidate } from "@/lib/payments";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { TransactionsScreen } from "./transactions-screen";

const boundary = vi.hoisted(() => ({
  list: vi.fn(),
  match: vi.fn(),
  loan: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  recordPersonalExpenseAction: vi.fn(),
  attachPersonalReceiptAction: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  listPaymentCandidatesAction: boundary.list,
  matchPaymentAction: boundary.match,
  recordDirectorLoanAction: boundary.loan,
  approveExpensesAction: vi.fn(),
  approveExpenseAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => window.location.pathname,
  useRouter: () => ({ refresh: boundary.refresh }),
}));

const amount = { currency: "GBP", minorUnits: "12000" } as const;
const incoming: ImportedStatementRow = {
  id: "incoming",
  transactionId: "bank-incoming",
  evidenceHash: "incoming-hash",
  rowNumber: 2,
  provider: "revolut",
  account: "Main",
  type: "TOPUP",
  completedDate: "2026-10-10",
  description: "Customer payment",
  reference: "INV-001",
  amount,
  originalAmount: amount,
  paymentAmount: amount,
  fee: { ...amount, minorUnits: "0" },
  balance: { ...amount, minorUnits: "24000" },
  exchangeRate: null,
  importedAt: "2026-10-11",
  expenseCategory: null,
  expenseCategoryName: null,
  expenseDescription: null,
  reviewable: false,
  expenseAmount: null,
  paymentEligible: true,
};
const suggested: PaymentCandidate = {
  invoiceId: "invoice-one",
  version: 3,
  number: "INV-001",
  customer: "Customer One",
  amount,
  referenceMatch: true,
};
const alternative: PaymentCandidate = {
  ...suggested,
  invoiceId: "invoice-two",
  number: "INV-002",
  customer: "Customer Two",
  referenceMatch: false,
};
const company = { id: "studio", name: "Example Studio" };
function chooseSource(source: "personal" | "customer") {
  fireEvent.change(screen.getByLabelText("Where did this money come from?"), {
    target: { value: source },
  });
}
function ui(rows = [incoming], confirmed = true) {
  return (
    <ShellProvider
      value={{
        company: {
          ...company,
          businessProfile: confirmed ? { countryCode: "GB", businessType: "uk-ltd" } : null,
        },
        companies: [company],
        email: "studio@example.test",
      }}
    >
      <TransactionsScreen companyId={company.id} transactions={rows} categories={[]} />
    </ShellProvider>
  );
}
function route(query = "") {
  window.history.replaceState(null, "", `/app/companies/studio/transactions${query}`);
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  boundary.list.mockResolvedValue({ data: [suggested, alternative] });
  boundary.match.mockResolvedValue({ success: true });
  boundary.loan.mockResolvedValue({ success: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("loads candidates lazily on customer source, pre-selects reference match, and gates match on consent", async () => {
  route();
  const page = render(ui());
  expect(boundary.list).not.toHaveBeenCalled();

  route("?item=incoming");
  page.rerender(ui());
  expect(boundary.list).not.toHaveBeenCalled();

  chooseSource("customer");
  const select = (await screen.findByLabelText("Invoice")) as HTMLSelectElement;
  expect(boundary.list).toHaveBeenCalledExactlyOnceWith("studio", "incoming");
  expect(select.value).toBe(suggested.invoiceId);

  fireEvent.change(select, { target: { value: alternative.invoiceId } });
  fireEvent.click(screen.getByRole("button", { name: "Review match" }));
  const dialog = within(await screen.findByRole("dialog"));
  const confirm = dialog.getByRole("button", { name: "Match payment" }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.click(confirm);
  expect(boundary.match).not.toHaveBeenCalled();

  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(confirm);
  await waitFor(() => expect(boundary.match).toHaveBeenCalledOnce());
  expect(boundary.match).toHaveBeenCalledWith("studio", {
    approvalId: expect.any(String),
    transactionId: incoming.id,
    evidenceHash: incoming.evidenceHash,
    invoiceId: alternative.invoiceId,
    invoiceVersion: alternative.version,
  });
  expect(boundary.refresh).toHaveBeenCalled();
});

it("does not fetch invoice candidates for outgoing payments", () => {
  const expense = {
    ...incoming,
    id: "expense",
    type: "CARD_PAYMENT",
    amount: { ...amount, minorUnits: "-12000" },
    expenseAmount: amount,
    description: "Card expense",
    reviewable: true,
    paymentEligible: false,
  };
  route("?item=expense");
  render(ui([incoming, expense]));
  expect(boundary.list).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Review loan" })).toBeNull();
});

it("retries failed candidate loading and requires explicit choice when no unique reference matches", async () => {
  boundary.list.mockRejectedValueOnce(new Error("network"));
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  const retry = await screen.findByRole("button", { name: "Retry loading invoices" });
  boundary.list.mockResolvedValueOnce({
    data: [{ ...suggested, referenceMatch: false }, alternative],
  });
  fireEvent.click(retry);
  const select = (await screen.findByLabelText("Invoice")) as HTMLSelectElement;
  expect(select.value).toBe("");
  expect(screen.queryByRole("button", { name: "Review match" })).toBeNull();
});

it("retries interrupted match with identical payload and resets consent after a stale version", async () => {
  boundary.match
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce({ error: "stale", stale: true });
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  await screen.findByLabelText("Invoice");
  fireEvent.click(screen.getByRole("button", { name: "Review match" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Match payment" }));
  await dialog.findByRole("alert");
  fireEvent.click(dialog.getByRole("button", { name: "Match payment" }));
  fireEvent.click(await dialog.findByRole("button", { name: "Reload invoices" }));
  await waitFor(() => expect(boundary.list).toHaveBeenCalledTimes(2));
  expect(boundary.match.mock.calls[0]).toEqual(boundary.match.mock.calls[1]);
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Review match" }));
  const next = within(await screen.findByRole("dialog"));
  expect((next.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect((next.getByRole("button", { name: "Match payment" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});

it("clears match controls when refreshed props show the payment was already matched", async () => {
  route("?item=incoming");
  const page = render(ui());
  chooseSource("customer");
  await screen.findByLabelText("Invoice");
  page.rerender(
    ui([{ ...incoming, matchedInvoice: { id: suggested.invoiceId, number: suggested.number } }]),
  );
  expect(screen.queryByRole("button", { name: "Review match" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review loan" })).toBeNull();
});

it("allows recording a director loan with consent even if invoice loading fails, and resets consent on cancel", async () => {
  boundary.list.mockRejectedValueOnce(new Error("network"));
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  await screen.findByRole("alert");

  chooseSource("personal");
  fireEvent.click(screen.getByRole("button", { name: "Review loan" }));
  const first = within(await screen.findByRole("dialog"));
  fireEvent.click(first.getByRole("checkbox"));
  fireEvent.click(first.getByRole("button", { name: "Keep reviewing" }));
  expect(boundary.loan).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Review loan" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect((dialog.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  const confirm = dialog.getByRole("button", { name: "Confirm loan" }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(confirm);
  await waitFor(() => expect(boundary.loan).toHaveBeenCalledOnce());
  expect(boundary.loan).toHaveBeenCalledWith("studio", {
    transactionId: incoming.id,
    evidenceHash: incoming.evidenceHash,
    approvalId: expect.any(String),
  });
  expect(boundary.match).not.toHaveBeenCalled();
});

it("retries interrupted loan confirmation with identical evidence and requires reload after stale conflict", async () => {
  boundary.loan.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce({
    error: "stale",
    stale: true,
  });
  route("?item=incoming");
  render(ui());
  chooseSource("personal");
  fireEvent.click(screen.getByRole("button", { name: "Review loan" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm loan" }));
  await dialog.findByRole("alert");
  const retry = dialog.getByRole("button", { name: "Confirm loan" }) as HTMLButtonElement;
  await waitFor(() => expect(retry.disabled).toBe(false));
  fireEvent.click(retry);
  await waitFor(() => expect(dialog.queryByRole("button", { name: "Confirm loan" })).toBeNull());
  expect((dialog.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect(boundary.loan.mock.calls[0]).toEqual(boundary.loan.mock.calls[1]);
  fireEvent.click(dialog.getByRole("button", { name: "Reload transaction" }));
  expect(boundary.refresh).toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("blocks director loan recording for unconfirmed companies", () => {
  route("?item=incoming");
  render(ui([incoming], false));
  chooseSource("personal");
  expect(screen.queryByRole("button", { name: "Review loan" })).toBeNull();
  expect(screen.getByRole("link", { name: "Open company settings" }).getAttribute("href")).toBe(
    "/app/companies/studio/settings",
  );
  expect(boundary.loan).not.toHaveBeenCalled();
});
