// @vitest-environment jsdom
import { ukVatRates } from "@ambial/countries/gb";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShellProvider } from "@/features/shell/shell-context";
import type { PersonalExpense } from "@/lib/personal-expenses";
import type { Receipt } from "@/lib/receipts";
import { PersonalExpenseDialog } from "./personal-expense-dialog";
import { PersonalExpenseDetail } from "./personal-expense-detail";

const boundary = vi.hoisted(() => ({
  record: vi.fn(),
  reverse: vi.fn(),
  unlink: vi.fn(),
  attach: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  reversePersonalExpenseAction: boundary.reverse,
  recordPersonalExpenseAction: boundary.record,
  unlinkPersonalReceiptAction: boundary.unlink,
  attachPersonalReceiptAction: boundary.attach,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: boundary.refresh }) }));
vi.mock("@/features/documents/receipt-client", () => ({
  uploadReceipt: vi.fn(),
  receiptFileUrl: () => "/original.pdf",
}));
vi.mock("@/features/documents/receipt-preview", () => ({
  ReceiptPreview: () => <div data-testid="receipt-preview" />,
}));

const expense: PersonalExpense = {
  id: "expense",
  supplier: "Hosting vendor",
  date: "2026-11-04",
  amount: { minorUnits: "2400", currency: "GBP" },
  category: "hosting",
  categoryName: "Hosting",
  purpose: "Company website",
  paidByName: "Founder",
};
const receipt: Receipt = {
  id: "receipt",
  fileName: "hosting.pdf",
  contentType: "application/pdf",
  uploadedAt: "2026-11-04",
  transactionId: null,
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it.each([false, true])(
  "parses minor units, gates submission on consent, and retries with identical approvalId (receipt=%s)",
  async (withReceipt) => {
    const recorded = vi.fn();
    render(
      <PersonalExpenseDialog
        companyId="company"
        companyName="Example Ltd"
        categories={[{ id: "hosting", name: "Hosting" }]}
        receipt={withReceipt ? receipt : undefined}
        onClose={vi.fn()}
        onRecorded={recorded}
      />,
    );
    fireEvent.change(screen.getByLabelText("Supplier"), { target: { value: expense.supplier } });
    fireEvent.change(screen.getByLabelText("Date paid"), { target: { value: expense.date } });
    fireEvent.change(screen.getByLabelText("Amount paid"), { target: { value: "24.00" } });
    fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "hosting" } });
    fireEvent.change(screen.getByLabelText("Business purpose"), {
      target: { value: expense.purpose },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review expense" }));
    const dialog = within(screen.getByRole("dialog"));
    const confirm = dialog.getByRole("button", { name: "Record expense" });
    expect(confirm).toHaveProperty("disabled", true);
    expect(boundary.record).not.toHaveBeenCalled();

    boundary.record
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ data: expense });
    fireEvent.click(dialog.getByRole("checkbox"));
    fireEvent.click(confirm);
    await dialog.findByRole("alert");
    fireEvent.click(confirm);
    await vi.waitFor(() => expect(recorded).toHaveBeenCalledWith(expense));
    expect(boundary.record.mock.calls[0]).toEqual(boundary.record.mock.calls[1]);
    expect(boundary.record.mock.calls[0]?.[1]).toMatchObject({
      amount: { currency: "GBP", minorUnits: "2400" },
      receiptId: withReceipt ? receipt.id : null,
      category: "hosting",
      categoryName: "Hosting",
    });
  },
);

it("excludes already-linked receipts from attach picker and requires a trimmed reason before reversing", async () => {
  const company = { id: "company", name: "Example Studio" };
  render(
    <ShellProvider value={{ company, companies: [company], email: "owner@example.test" }}>
      <PersonalExpenseDetail
        companyId="company"
        expense={expense}
        receipts={[
          receipt,
          { ...receipt, id: "used", fileName: "used.pdf", personalExpenseId: "another" },
        ]}
        onClose={vi.fn()}
      />
    </ShellProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Choose from Documents" }));
  expect(screen.queryByRole("option", { name: "used.pdf" })).toBeNull();
  expect(screen.getByRole("option", { name: "hosting.pdf" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Reverse expense" }));
  const dialog = within(screen.getByRole("dialog"));
  const confirm = dialog.getByRole("button", { name: "Reverse expense" });
  expect(confirm).toHaveProperty("disabled", true);
  fireEvent.change(dialog.getByRole("textbox"), { target: { value: "  Entered twice  " } });
  expect(confirm).toHaveProperty("disabled", false);
  boundary.reverse.mockResolvedValue({ success: true });
  fireEvent.click(confirm);
  await vi.waitFor(() => expect(boundary.refresh).toHaveBeenCalledOnce());
  expect(boundary.reverse).toHaveBeenCalledExactlyOnceWith("company", {
    expenseId: expense.id,
    amount: expense.amount,
    reason: "Entered twice",
  });
});

it("clears selected VAT rate, shows pre-registration notice, and omits VAT when date moves before effectiveFrom", async () => {
  const vatCompany = {
    id: "company",
    name: "VAT Studio Ltd",
    businessProfile: { countryCode: "GB", businessType: "limited-company" },
    vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
  } as const;
  const recorded = vi.fn();
  boundary.record.mockResolvedValue({ data: expense });

  render(
    <ShellProvider value={{ company: vatCompany, companies: [vatCompany], email: "o@e.test" }}>
      <PersonalExpenseDialog
        companyId="company"
        companyName={vatCompany.name}
        categories={[{ id: "hosting", name: "Hosting" }]}
        onClose={vi.fn()}
        onRecorded={recorded}
      />
    </ShellProvider>,
  );

  fireEvent.change(screen.getByLabelText("Supplier"), { target: { value: "Cloud Co" } });
  fireEvent.change(screen.getByLabelText("Date paid"), { target: { value: "2026-04-10" } });
  fireEvent.change(screen.getByLabelText("Amount paid"), { target: { value: "24.00" } });
  fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "hosting" } });
  fireEvent.change(screen.getByLabelText("Business purpose"), { target: { value: "Servers" } });

  const vatSelect = screen.getByLabelText("VAT rate") as HTMLSelectElement;
  fireEvent.change(vatSelect, { target: { value: ukVatRates.standard20.id } });
  expect(vatSelect.value).toBe(ukVatRates.standard20.id);

  // Move date before VAT effectiveFrom -> picker disappears, notice explains why, and VAT is cleared.
  fireEvent.change(screen.getByLabelText("Date paid"), { target: { value: "2026-03-15" } });
  expect(screen.queryByLabelText("VAT rate")).toBeNull();
  expect(screen.getByText(/dated before your VAT registration date/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Review expense" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Record expense" }));
  await vi.waitFor(() => expect(recorded).toHaveBeenCalledOnce());
  expect(boundary.record.mock.calls[0]?.[1]).not.toHaveProperty("vatRateId");
});

it("rescales exact decimals on currency switch in PersonalExpenseDialog and blocks incompatible fractions", () => {
  render(
    <PersonalExpenseDialog
      companyId="company"
      companyName="Example Ltd"
      categories={[{ id: "hosting", name: "Hosting" }]}
      onClose={vi.fn()}
      onRecorded={vi.fn()}
    />,
  );
  const amountInput = screen.getByLabelText("Amount paid") as HTMLInputElement;
  const currencySelect = screen.getByLabelText("Currency") as HTMLSelectElement;

  fireEvent.change(amountInput, { target: { value: "24.00" } });
  fireEvent.change(currencySelect, { target: { value: "JPY" } });
  expect(amountInput.value).toBe("24");
  expect(amountInput.placeholder).toBe("0");

  fireEvent.change(currencySelect, { target: { value: "GBP" } });
  expect(amountInput.value).toBe("24.00");
  fireEvent.change(amountInput, { target: { value: "24.50" } });
  fireEvent.change(currencySelect, { target: { value: "JPY" } });
  // Non-zero fractional precision is preserved (not silently rounded) so validation catches it.
  expect(amountInput.value).toBe("24.50");
});
