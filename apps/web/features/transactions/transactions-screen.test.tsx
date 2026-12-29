// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RecordExpensesInput } from "@/lib/expenses";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { TransactionsScreen } from "./transactions-screen";

const { approve, refresh } = vi.hoisted(() => ({
  approve:
    vi.fn<
      (
        companyId: string,
        input: RecordExpensesInput,
      ) => Promise<{ success: true } | { error: string }>
    >(),
  refresh: vi.fn(),
}));

vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  recordPersonalExpenseAction: vi.fn(),
  attachPersonalReceiptAction: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  approveExpensesAction: approve,
  approveExpenseAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => window.location.pathname,
  useRouter: () => ({ refresh }),
}));

function payment(id: string, currency: "GBP" | "EUR" = "GBP"): ImportedStatementRow {
  const amount = { currency, minorUnits: currency === "GBP" ? "-201" : "-457" };
  return {
    id,
    transactionId: id,
    evidenceHash: `hash-${id}`,
    rowNumber: 2,
    provider: "revolut",
    account: "Main",
    type: "CARD_PAYMENT",
    completedDate: "2026-10-10",
    description: `Facebook ${id}`,
    reference: "",
    amount,
    paymentAmount: amount,
    originalAmount: amount,
    fee: { currency, minorUnits: "0" },
    balance: { currency, minorUnits: "150000" },
    exchangeRate: null,
    importedAt: "2026-10-11",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: { currency, minorUnits: currency === "GBP" ? "201" : "457" },
    reviewable: true,
  };
}

const company = { id: "studio", name: "Example Studio" };
const categories = [{ id: "marketing", name: "Marketing & advertising" }];
function review(rows: ImportedStatementRow[]) {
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
  vi.unstubAllGlobals();
  cleanup();
  vi.resetAllMocks();
});

it("selects only matching eligible expenses, preserves per-currency totals, and retries identical approvalId", async () => {
  window.history.replaceState(
    null,
    "",
    "/app/companies/studio/transactions?view=review&q=Facebook",
  );
  const eligible = Array.from({ length: 30 }, (_, i) =>
    payment(String(i), i === 29 ? "EUR" : "GBP"),
  );
  render(
    review([
      ...eligible,
      { ...payment("recorded"), expenseCategory: "other" },
      { ...payment("refund"), reviewable: false },
      { ...payment("unrelated"), description: "Office rent" },
    ]),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /Select all 30 matching payments/i }));
  const allSelected = within(screen.getByRole("region", { name: "30 payments selected" }));
  expect(allSelected.getByText("£58.29 GBP")).toBeTruthy();
  expect(allSelected.getByText("€4.57 EUR")).toBeTruthy();

  const euro = screen.getByRole("checkbox", { name: /Select Facebook 29,/ });
  fireEvent.click(euro);
  const gbpOnly = within(screen.getByRole("region", { name: "29 payments selected" }));
  expect(gbpOnly.queryByText("€4.57 EUR")).toBeNull();
  fireEvent.click(euro);

  fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "marketing" } });
  fireEvent.change(screen.getByLabelText("Description (optional)"), {
    target: { value: "Autumn ads" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review 30 expenses" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(approve).not.toHaveBeenCalled();

  approve
    .mockRejectedValueOnce(new Error("Connection interrupted"))
    .mockResolvedValueOnce({ success: true });
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Record 30 expenses" }));
  await dialog.findByRole("alert");
  fireEvent.click(dialog.getByRole("button", { name: "Record 30 expenses" }));

  expect(approve.mock.calls).toHaveLength(2);
  const [first, retry] = approve.mock.calls;
  expect(first).toEqual(retry);
  expect(first?.[0]).toBe(company.id);
  expect(first?.[1]).toMatchObject({
    approvalId: expect.any(String),
    category: "marketing",
    categoryName: categories[0]?.name,
    expenseDescription: "Autumn ads",
  });
  expect(first?.[1].transactions).toHaveLength(30);
  expect(first?.[1].transactions).toEqual(
    expect.arrayContaining(
      eligible.map(({ id, evidenceHash }) => ({ transactionId: id, evidenceHash })),
    ),
  );
});

it("drops selection when search changes and hides bulk checkboxes in All transactions", () => {
  const route = "/app/companies/studio/transactions";
  window.history.replaceState(null, "", `${route}?view=review`);
  const rows = [payment("one"), payment("two")];
  const ui = render(review(rows));
  fireEvent.click(screen.getByRole("checkbox", { name: /Select Facebook one/i }));
  window.history.replaceState(null, "", `${route}?view=review&q=two`);
  ui.rerender(review(rows));
  expect(
    (screen.getByRole("checkbox", { name: /Select Facebook two/i }) as HTMLInputElement).checked,
  ).toBe(false);
  expect(screen.queryByRole("button", { name: /Review 1 expense/i })).toBeNull();
  window.history.replaceState(null, "", route);
  ui.rerender(review(rows));
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("switches to row-click toggle while selecting, supports shift-click ranges, and restores links when empty", () => {
  window.history.replaceState(null, "", "/app/companies/studio/transactions?view=review");
  render(review([payment("one"), payment("two"), payment("three")]));
  expect(screen.getByRole("link", { name: "Facebook two" })).toBeTruthy();

  const first = screen.getByRole("checkbox", { name: /Select Facebook one/i });
  const third = screen.getByRole("checkbox", { name: /Select Facebook three/i });
  fireEvent.click(first);
  fireEvent.mouseDown(third, { shiftKey: true });
  fireEvent.click(third);
  expect(screen.getByRole("region", { name: "3 payments selected" })).toBeTruthy();

  fireEvent.click(screen.getByText("Facebook one"));
  fireEvent.click(screen.getByText("Facebook two"));
  fireEvent.click(screen.getByText("Facebook three"));
  expect(screen.getByRole("link", { name: "Facebook two" })).toBeTruthy();
});

it("keeps outgoing expense bulk selection separate from incoming deposits", () => {
  window.history.replaceState(null, "", "/app/companies/studio/transactions?view=review");
  const amount = { minorUnits: "7500", currency: "GBP" } as const;
  const incoming = {
    ...payment("deposit"),
    type: "TOPUP",
    amount,
    originalAmount: amount,
    paymentAmount: amount,
    expenseAmount: null,
    reviewable: false,
    paymentEligible: true,
  };
  const ui = render(review([payment("supplier"), incoming]));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all 1 matching payment" }));
  expect(screen.getByRole("region", { name: "1 payment selected" })).toBeTruthy();
  expect(screen.queryByRole("checkbox", { name: /Select Facebook deposit/ })).toBeNull();
  ui.rerender(review([incoming]));
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("filters by status together with account and search, clearing selection and item param", () => {
  const deposit = {
    ...payment("owner"),
    type: "TOPUP",
    amount: { currency: "GBP", minorUnits: "5000" } as const,
    reviewable: false,
    expenseAmount: null,
    paymentEligible: true,
  };
  const rows = [
    deposit,
    { ...deposit, id: "other-wallet", account: "Savings" },
    { ...deposit, id: "income", description: "Another deposit" },
    payment("supplier"),
  ];
  const params = new URLSearchParams({
    view: "review",
    wallet: JSON.stringify(["Main", "GBP"]),
    q: "Facebook",
    item: "supplier",
  });
  window.history.replaceState(null, "", `/app/companies/studio/transactions?${params}`);
  const ui = render(review(rows));
  fireEvent.click(screen.getByRole("checkbox", { name: /Select Facebook supplier,/ }));
  fireEvent.change(screen.getByRole("combobox", { name: "Status" }), {
    target: { value: "unclassified" },
  });
  ui.rerender(review(rows));
  expect(screen.getByRole("table").querySelectorAll("tbody tr")).toHaveLength(1);
  expect(screen.queryByRole("region", { name: "1 payment selected" })).toBeNull();
  const next = new URLSearchParams(window.location.search);
  expect(next.get("q")).toBe("Facebook");
  expect(next.get("wallet")).toBe(params.get("wallet"));
  expect(next.get("status")).toBe("unclassified");
  expect(next.has("item")).toBe(false);
});
