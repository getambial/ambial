// @vitest-environment jsdom
import { waitFor, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
          businessProfile: confirmed
            ? { countryCode: "GB", businessType: "limited-company" }
            : null,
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

it("loads candidates on opening an incoming payment and confirms the chosen invoice, evidence and version before matching", async () => {
  route();
  const page = render(ui());
  expect(boundary.list).not.toHaveBeenCalled();
  expect(screen.getByRole("checkbox", { name: /Select all 1 matching deposit/ })).toHaveProperty(
    "checked",
    false,
  );
  route("?item=incoming");
  page.rerender(ui());
  expect(boundary.list).not.toHaveBeenCalled();
  chooseSource("customer");
  const select = await screen.findByLabelText("Invoice");
  expect(boundary.list).toHaveBeenCalledExactlyOnceWith("studio", "incoming");
  expect((select as HTMLSelectElement).value).toBe(suggested.invoiceId);
  expect(screen.getByText(/Suggested from the payment reference/)).toBeTruthy();
  fireEvent.change(select, { target: { value: alternative.invoiceId } });
  fireEvent.click(screen.getByRole("button", { name: "Review match" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("Customer Two")).toBeTruthy();
  expect(dialog.getByText("INV-002")).toBeTruthy();
  expect(dialog.getAllByText("£120.00 GBP")).toHaveLength(3);
  const confirm = dialog.getByRole("button", { name: "Match payment" });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(confirm);
  expect(boundary.match).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("checkbox", { name: /approve this match for Example Studio/ }));
  fireEvent.click(confirm);
  await screen.findByText("Payment matched");
  expect(boundary.match).toHaveBeenCalledExactlyOnceWith("studio", {
    transactionId: incoming.id,
    evidenceHash: incoming.evidenceHash,
    invoiceId: alternative.invoiceId,
    invoiceVersion: alternative.version,
  });
  expect(screen.getByText("Invoice INV-002 is Paid.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "View invoice INV-002" }).getAttribute("href")).toBe(
    "/app/companies/studio/invoices?invoice=invoice-two",
  );
  expect(boundary.refresh).toHaveBeenCalled();
});

it("opens outgoing payments without fetching invoice candidates", () => {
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
  route("?view=review");
  const page = render(ui([incoming, expense]));
  expect(screen.getByRole("link", { name: "Customer payment" })).toBeTruthy();
  expect(
    screen.getByRole("checkbox", { name: /Select all 1 matching expense payment/ }),
  ).toBeTruthy();
  route("?item=expense");
  page.rerender(ui([incoming, expense]));
  expect(boundary.list).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Review loan" })).toBeNull();
});

it("requires a choice for multiple candidates without a unique reference suggestion and retries loading", async () => {
  boundary.list.mockRejectedValueOnce(new Error("network"));
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  const retry = await screen.findByRole("button", { name: "Retry loading invoices" });
  boundary.list.mockResolvedValueOnce({
    data: [{ ...suggested, referenceMatch: false }, alternative],
  });
  fireEvent.click(retry);
  const select = await screen.findByLabelText("Invoice");
  expect((select as HTMLSelectElement).value).toBe("");
  expect(screen.queryByRole("button", { name: "Review match" })).toBeNull();
});

it("retries interrupted confirmation with the same match and requires renewed review after a stale version", async () => {
  boundary.match
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce({ error: "Invoice changed. Review it again.", stale: true });
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  await screen.findByLabelText("Invoice");
  fireEvent.click(screen.getByRole("button", { name: "Review match" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Match payment" }));
  await dialog.findByText(/Retry this match/);
  fireEvent.click(dialog.getByRole("button", { name: "Match payment" }));
  fireEvent.click(await dialog.findByRole("button", { name: "Reload invoices" }));
  await screen.findByText("Review the updated invoices");
  expect(boundary.match.mock.calls[0]).toEqual(boundary.match.mock.calls[1]);
  expect(boundary.list).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review match" }));
  const next = within(await screen.findByRole("dialog"));
  expect((next.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect((next.getByRole("button", { name: "Match payment" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});

it("shows a saved match and invoice link without loading candidates", () => {
  route("?item=incoming");
  render(
    ui([{ ...incoming, matchedInvoice: { id: suggested.invoiceId, number: suggested.number } }]),
  );
  expect(screen.getByText("Payment matched")).toBeTruthy();
  expect(screen.getByRole("link", { name: "View invoice INV-001" })).toBeTruthy();
  expect(boundary.list).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Review match" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review loan" })).toBeNull();
});

it("updates the selected payment when a refreshed record was matched elsewhere", async () => {
  route("?item=incoming");
  const page = render(ui());
  chooseSource("customer");
  await screen.findByLabelText("Invoice");
  page.rerender(
    ui([{ ...incoming, matchedInvoice: { id: suggested.invoiceId, number: suggested.number } }]),
  );
  expect(screen.getByText("Payment matched")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Review match" })).toBeNull();
});

it("keeps an unmatched payment visible when there are no eligible invoices", async () => {
  boundary.list.mockResolvedValueOnce({ data: [] });
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  expect(
    await screen.findByText("No unpaid issued invoices match this payment amount and currency."),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Review match" })).toBeNull();
  expect(boundary.match).not.toHaveBeenCalled();
});

it("requires explicit confirmation of your own advance even when invoice loading fails", async () => {
  boundary.list.mockRejectedValueOnce(new Error("network"));
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  await screen.findByText("Invoices unavailable");
  expect(boundary.loan).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  chooseSource("personal");
  fireEvent.click(screen.getByRole("button", { name: "Review loan" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getAllByText("Example Studio")).toHaveLength(2);
  expect(dialog.getByText("10 Oct 2026")).toBeTruthy();
  expect(dialog.getAllByText("£120.00 GBP")).toHaveLength(2);
  expect(dialog.getByText(/The company will owe you this amount/)).toBeTruthy();
  const confirm = dialog.getByRole("button", { name: "Confirm loan" });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(confirm);
  expect(boundary.loan).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("checkbox", { name: /my own advance to Example Studio/ }));
  fireEvent.click(confirm);
  await screen.findByText("Director’s loan recorded");
  expect(boundary.loan).toHaveBeenCalledExactlyOnceWith("studio", {
    transactionId: incoming.id,
    evidenceHash: incoming.evidenceHash,
  });
  expect(boundary.match).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Review match" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review loan" })).toBeNull();
  expect(boundary.refresh).toHaveBeenCalled();
});

it("keeps invoice matching available and cancellation records no loan", async () => {
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  await screen.findByLabelText("Invoice");
  expect(boundary.loan).not.toHaveBeenCalled();
  chooseSource("personal");
  fireEvent.click(screen.getByRole("button", { name: "Review loan" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Keep reviewing" }));
  expect(boundary.loan).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  chooseSource("customer");
  await screen.findByRole("button", { name: "Review match" });
  chooseSource("personal");
  fireEvent.click(screen.getByRole("button", { name: "Review loan" }));
  const next = within(await screen.findByRole("dialog"));
  expect((next.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
});

it("retries interrupted loan confirmation with the same evidence and renews review after a conflict", async () => {
  boundary.loan.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce({
    error: "The payment changed. Review it again.",
    stale: true,
  });
  route("?item=incoming");
  render(ui());
  chooseSource("customer");
  await screen.findByLabelText("Invoice");
  chooseSource("personal");
  fireEvent.click(screen.getByRole("button", { name: "Review loan" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm loan" }));
  await dialog.findByText(/Retry this confirmation/);
  const retry = dialog.getByRole("button", { name: "Confirm loan" }) as HTMLButtonElement;
  await waitFor(() => expect(retry.disabled).toBe(false));
  fireEvent.click(retry);
  await dialog.findByText("The payment changed. Review it again.");
  expect((dialog.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect(boundary.loan.mock.calls[0]).toEqual(boundary.loan.mock.calls[1]);
  expect(dialog.queryByRole("button", { name: "Confirm loan" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Reload transaction" }));
  expect(boundary.refresh).toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows a saved loan in the table and detail without loading invoices or allowing reclassification", () => {
  route("?item=incoming");
  render(ui([{ ...incoming, directorLoan: true, paymentEligible: false }]));
  const row = screen.getByRole("row", { name: /Customer payment/ });
  expect(within(row).getAllByText("Director’s loan").length).toBeGreaterThan(0);
  expect(screen.getByText("Director’s loan recorded")).toBeTruthy();
  expect(boundary.list).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Review loan" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review match" })).toBeNull();
});

it("asks a legacy company to confirm its profile before recording personal funds", () => {
  route("?item=incoming");
  render(ui([incoming], false));
  chooseSource("personal");
  expect(screen.getByRole("link", { name: "Open company settings" }).getAttribute("href")).toBe(
    "/app/companies/studio/settings",
  );
  expect(screen.queryByRole("button", { name: "Review loan" })).toBeNull();
  expect(boundary.loan).not.toHaveBeenCalled();
  expect(boundary.list).not.toHaveBeenCalled();
});
