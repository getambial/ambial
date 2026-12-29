// @vitest-environment jsdom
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
  ReceiptPreview: ({ receipt }: { receipt: Receipt }) => <p>Preview {receipt.fileName}</p>,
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
  "records a reviewed personal expense with optional receipt %s and retries the same proposal",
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
    if (withReceipt) expect(dialog.getByText("Preview hosting.pdf")).toBeTruthy();
    else expect(dialog.getByText("No receipt attached")).toBeTruthy();
    boundary.record
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ data: expense });
    fireEvent.click(dialog.getByRole("checkbox"));
    fireEvent.click(confirm);
    await dialog.findByText(/Retry this confirmation/);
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

it("attaches existing evidence after recording without recording another expense", async () => {
  boundary.attach.mockResolvedValue({ success: true });
  const page = render(
    <PersonalExpenseDetail
      companyId="company"
      expense={expense}
      receipts={[
        receipt,
        { ...receipt, id: "used", fileName: "used.pdf", personalExpenseId: "another" },
      ]}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getByText("No receipt attached")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Choose from Documents" }));
  expect(screen.queryByRole("option", { name: "used.pdf" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Unmatched receipt"), { target: { value: "receipt" } });
  fireEvent.click(screen.getByRole("button", { name: "Review receipt link" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("£24.00 GBP")).toBeTruthy();
  expect(boundary.attach).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Link receipt" }));
  await screen.findByText("Receipt linked.");
  expect(boundary.attach).toHaveBeenCalledExactlyOnceWith("company", "receipt", "expense");
  expect(boundary.record).not.toHaveBeenCalled();
  page.rerender(
    <PersonalExpenseDetail
      companyId="company"
      expense={expense}
      receipts={[{ ...receipt, personalExpenseId: expense.id }]}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getByRole("link", { name: "hosting.pdf" }).getAttribute("href")).toBe(
    "/app/companies/company/documents?document=receipt",
  );
});

it("keeps the expense and other evidence when correcting a receipt link", async () => {
  boundary.unlink.mockResolvedValue({ success: true });
  render(
    <PersonalExpenseDetail
      companyId="company"
      expense={expense}
      receipts={[
        { ...receipt, personalExpenseId: expense.id },
        { ...receipt, id: "second", fileName: "second.pdf", personalExpenseId: expense.id },
      ]}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Unlink hosting.pdf" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("Preview hosting.pdf")).toBeTruthy();
  expect(boundary.unlink).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Unlink receipt" }));
  await screen.findByText("Receipt unlinked.");
  expect(boundary.unlink).toHaveBeenCalledExactlyOnceWith("company", "receipt", "expense");
  expect(boundary.record).not.toHaveBeenCalled();
});

it("requires a reason and confirmation for the displayed expense and shows its reversal history", async () => {
  const company = { id: "company", name: "Example Studio" };
  const detail = (entry: PersonalExpense) => (
    <ShellProvider value={{ company, companies: [company], email: "owner@example.test" }}>
      <PersonalExpenseDetail companyId="company" expense={entry} receipts={[]} onClose={vi.fn()} />
    </ShellProvider>
  );
  const page = render(detail(expense));
  fireEvent.click(screen.getByRole("button", { name: "Reverse expense" }));
  const dialog = within(screen.getByRole("dialog"));
  const confirm = dialog.getByRole("button", { name: "Reverse expense" });
  expect(confirm).toHaveProperty("disabled", true);
  expect(dialog.getByText("£24.00 GBP")).toBeTruthy();
  fireEvent.change(dialog.getByLabelText("Reason for reversal"), {
    target: { value: "  Entered twice  " },
  });
  expect(boundary.reverse).not.toHaveBeenCalled();
  boundary.reverse.mockResolvedValue({ success: true });
  fireEvent.click(confirm);
  await vi.waitFor(() => expect(boundary.refresh).toHaveBeenCalledOnce());
  expect(boundary.reverse).toHaveBeenCalledExactlyOnceWith("company", {
    expenseId: expense.id,
    amount: expense.amount,
    reason: "Entered twice",
  });
  page.rerender(
    detail({
      ...expense,
      reversal: {
        reason: "Entered twice",
        reversedAt: "2026-12-04T18:00:00Z",
        reversedByName: "Alex",
      },
    }),
  );
  expect(screen.getByText("Entered twice")).toBeTruthy();
  expect(screen.getByText("Alex")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Reverse expense" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Upload receipt" })).toBeNull();
});
