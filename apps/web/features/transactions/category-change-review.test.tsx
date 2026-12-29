// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ShellProvider } from "../shell/shell-context";
import { CategoryChangeDialog } from "./category-change-review";
import { ImportedTransactionDetail } from "./imported-transaction-detail";
import { TransactionTable } from "./transaction-table";

const { change, refresh } = vi.hoisted(() => ({ change: vi.fn(), refresh: vi.fn() }));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  changeExpenseCategoriesAction: change,
  approveExpensesAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("./transaction-receipts", () => ({ TransactionReceipts: () => null }));

const company = {
  id: "studio",
  name: "Example Studio",
  businessProfile: { countryCode: "GB", businessType: "limited-company" },
} as const;
const categories = [
  { id: "marketing", name: "Marketing" },
  { id: "hosting", name: "Hosting" },
];
function expense(id: string, currency: "GBP" | "EUR" = "GBP"): ImportedStatementRow {
  const amount = { currency, minorUnits: "-12001" };
  return {
    id,
    transactionId: id,
    evidenceHash: `hash-${id}`,
    rowNumber: 1,
    provider: "revolut",
    account: "Main",
    type: "CARD_PAYMENT",
    completedDate: "2026-10-10",
    description: `Expense ${id}`,
    reference: "",
    amount,
    paymentAmount: amount,
    originalAmount: amount,
    fee: { currency, minorUnits: "0" },
    balance: amount,
    exchangeRate: null,
    importedAt: "2026-10-11",
    expenseCategory: "marketing",
    expenseCategoryName: "Marketing",
    expenseDescription: "October campaign",
    expenseAmount: { currency, minorUnits: "12001" },
    reviewable: true,
    expenseCategoryRevision: 2,
  };
}
function wrap(content: React.ReactNode) {
  return (
    <ShellProvider value={{ company, companies: [company], email: "test@example.test" }}>
      {content}
    </ShellProvider>
  );
}
function table(rows: ImportedStatementRow[], onChanged = vi.fn()) {
  return wrap(
    <TransactionTable
      rows={rows}
      review={false}
      hrefFor={(row) => `/transactions?item=${row.id}`}
      dismissDetail={vi.fn()}
      categories={categories}
      onRecorded={vi.fn()}
      onCategoriesChanged={onChanged}
    />,
  );
}
function openBulk() {
  fireEvent.click(screen.getByRole("checkbox", { name: /Select all .* approved expense/ }));
  fireEvent.change(screen.getByLabelText("New category"), { target: { value: "hosting" } });
  fireEvent.click(screen.getByRole("button", { name: "Review category change" }));
  return within(screen.getByRole("dialog"));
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

it("reviews single approved expenses with category history and exact consent", async () => {
  change.mockResolvedValue({ success: true });
  const closed = vi.fn();
  const row = {
    ...expense("one"),
    expenseCategoryHistory: [
      {
        revision: 2,
        fromCategoryName: "Other",
        toCategoryName: "Marketing",
        changedAt: "2026-10-11T12:00:00Z",
        changedByName: "Founder",
      },
    ],
  };
  render(
    wrap(
      <ImportedTransactionDetail
        companyId={company.id}
        companyName={company.name}
        row={row}
        categories={categories}
        onClose={closed}
      />,
    ),
  );
  expect(screen.getByText("Category history")).toBeTruthy();
  expect(screen.getByText("Other → Marketing")).toBeTruthy();
  expect(screen.getByText(/by Founder/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Change category" }));
  expect(screen.queryByRole("option", { name: "Marketing" })).toBeNull();
  fireEvent.change(screen.getByLabelText("New category"), { target: { value: "hosting" } });
  fireEvent.click(screen.getByRole("button", { name: "Review category change" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(
    (dialog.getByRole("button", { name: "Change category" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Change category" }));
  await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  expect(change).toHaveBeenCalledWith(company.id, {
    approvalId: expect.any(String),
    category: "hosting",
    categoryName: "Hosting",
    transactions: [
      {
        transactionId: "one",
        evidenceHash: "hash-one",
        category: "marketing",
        categoryName: "Marketing",
        categoryRevision: 2,
      },
    ],
  });
});

it("keeps approved and deposit selection separate and toggles approved rows", () => {
  const deposit = {
    ...expense("deposit"),
    expenseCategory: null,
    expenseAmount: null,
    paymentEligible: true,
    amount: { currency: "GBP", minorUnits: "12001" },
  } satisfies ImportedStatementRow;
  render(
    table([
      expense("one"),
      expense("two"),
      deposit,
      { ...expense("pending"), expenseCategory: null },
    ]),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /Select Expense one,/ }));
  expect(
    (screen.getByRole("checkbox", { name: /Select Expense deposit,/ }) as HTMLInputElement)
      .disabled,
  ).toBe(true);
  expect(screen.queryByRole("checkbox", { name: /Select Expense pending,/ })).toBeNull();
  fireEvent.click(screen.getByText("Expense two"));
  expect(screen.getByRole("region", { name: "2 approved expenses selected" })).toBeTruthy();
  fireEvent.click(screen.getByText("Expense one"));
  expect(screen.getByRole("region", { name: "1 approved expense selected" })).toBeTruthy();
});

it("shows each currency and mixed current categories, preserves no-op snapshots, and retries unchanged approval", async () => {
  change.mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValueOnce({ success: true });
  const changed = vi.fn();
  render(
    table(
      [
        expense("one"),
        { ...expense("two", "EUR"), expenseCategory: "hosting", expenseCategoryName: "Hosting" },
      ],
      changed,
    ),
  );
  const dialog = openBulk();
  expect(dialog.getByText(/1 selected expense already uses Hosting/)).toBeTruthy();
  expect(dialog.getByText("Marketing → Hosting")).toBeTruthy();
  expect(dialog.getByText("Hosting → Hosting")).toBeTruthy();
  expect(dialog.getAllByText("£120.01 GBP")).toHaveLength(2);
  expect(dialog.getAllByText("€120.01 EUR")).toHaveLength(2);
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Change category" }));
  await dialog.findByText(/could not be confirmed/);
  fireEvent.click(dialog.getByRole("button", { name: "Change category" }));
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(1));
  expect(change.mock.calls).toHaveLength(2);
  expect(change.mock.calls[0]).toEqual(change.mock.calls[1]);
  expect(change.mock.calls[0]?.[1].transactions).toHaveLength(2);
});

it("blocks a stale category change until reloading", async () => {
  change.mockResolvedValue({ error: "The category changed.", stale: true });
  render(table([expense("one")]));
  const dialog = openBulk();
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Change category" }));
  await dialog.findByText("The category changed.");
  expect(dialog.queryByRole("button", { name: "Change category" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Reload transactions" }));
  expect(refresh).toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("disables a selection whose category would not change", () => {
  render(table([expense("one")]));
  fireEvent.click(screen.getByRole("checkbox", { name: /Select all 1 approved expense/ }));
  fireEvent.change(screen.getByLabelText("New category"), { target: { value: "marketing" } });
  expect(
    (screen.getByRole("button", { name: "Review category change" }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

it("keeps the reviewed rows and category unchanged if records refresh during confirmation", async () => {
  change.mockResolvedValue({ success: true });
  const original = expense("one");
  const props = {
    companyId: company.id,
    companyName: company.name,
    onClose: vi.fn(),
    onChanged: vi.fn(),
    onStale: vi.fn(),
  };
  const ui = render(
    <CategoryChangeDialog
      {...props}
      rows={[original]}
      category={{ id: "hosting", name: "Hosting" }}
    />,
  );
  fireEvent.click(screen.getByRole("checkbox"));
  ui.rerender(
    <CategoryChangeDialog
      {...props}
      rows={[
        {
          ...original,
          expenseCategory: "other",
          expenseCategoryName: "Other",
          expenseCategoryRevision: 3,
        },
      ]}
      category={{ id: "other", name: "Other" }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Change category" }));
  await vi.waitFor(() => expect(change).toHaveBeenCalled());
  expect(change.mock.calls[0]?.[1]).toMatchObject({
    category: "hosting",
    categoryName: "Hosting",
    transactions: [
      {
        transactionId: "one",
        category: "marketing",
        categoryName: "Marketing",
        categoryRevision: 2,
      },
    ],
  });
});
