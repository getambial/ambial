// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Receipt } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { ReceiptLinkDialog } from "./receipt-link-dialog";

const boundary = vi.hoisted(() => ({ link: vi.fn() }));
vi.mock("./receipt-client", () => ({
  setReceiptLink: boundary.link,
  receiptFileUrl: () => "/original.pdf",
}));
const receipt: Receipt = {
  id: "receipt",
  fileName: "contractor.pdf",
  contentType: "application/pdf",
  uploadedAt: "2026-12-04",
  transactionId: null,
};
const amount = { minorUnits: "-7500", currency: "GBP" } as const;
const row: ImportedStatementRow = {
  id: "payment",
  transactionId: "source",
  provider: "revolut",
  evidenceHash: "hash",
  rowNumber: 2,
  type: "TRANSFER",
  account: "Main",
  completedDate: "2026-12-03",
  description: "Contractor",
  reference: "INV-1",
  amount,
  paymentAmount: amount,
  originalAmount: amount,
  fee: { ...amount, minorUnits: "0" },
  balance: { ...amount, minorUnits: "2500" },
  exchangeRate: null,
  importedAt: "2026-12-04",
  expenseCategory: null,
  expenseCategoryName: null,
  expenseDescription: null,
  expenseAmount: null,
  reviewable: false,
};
function props() {
  return {
    receipt,
    companyId: "studio",
    companyName: "Example Studio",
    transactions: [row],
    unlink: false,
    onClose: vi.fn(),
    onChanged: vi.fn(),
  };
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("requires a manual payment choice, keeps the original available, and clears a choice when search changes", async () => {
  const value = props();
  render(<ReceiptLinkDialog {...value} />);
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByTitle("Preview of contractor.pdf")).toBeTruthy();
  expect((dialog.getByRole("button", { name: "Link receipt" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.change(dialog.getByLabelText("Bank transaction"), { target: { value: row.id } });
  fireEvent.change(dialog.getByLabelText("Search transactions"), {
    target: { value: "different merchant" },
  });
  expect((dialog.getByRole("button", { name: "Link receipt" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(boundary.link).not.toHaveBeenCalled();
  fireEvent.change(dialog.getByLabelText("Search transactions"), { target: { value: "75" } });
  fireEvent.change(dialog.getByLabelText("Bank transaction"), { target: { value: row.id } });
  boundary.link.mockResolvedValue(undefined);
  fireEvent.click(dialog.getByRole("button", { name: "Link receipt" }));
  await vi.waitFor(() =>
    expect(value.onChanged).toHaveBeenCalledWith({ ...receipt, transactionId: row.id }),
  );
  expect(boundary.link).toHaveBeenCalledWith("studio", receipt.id, null, row.id);
});

it("retries an interrupted unlink against the same reviewed link", async () => {
  const value = { ...props(), receipt: { ...receipt, transactionId: row.id }, unlink: true };
  boundary.link.mockRejectedValueOnce(new Error("Connection interrupted. Retry."));
  render(<ReceiptLinkDialog {...value} />);
  const dialog = within(screen.getByRole("dialog"));
  expect(boundary.link).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Unlink receipt" }));
  await dialog.findByText("Connection interrupted. Retry.");
  expect(value.onChanged).not.toHaveBeenCalled();
  boundary.link.mockResolvedValue(undefined);
  fireEvent.click(dialog.getByRole("button", { name: "Unlink receipt" }));
  await vi.waitFor(() =>
    expect(value.onChanged).toHaveBeenCalledWith({ ...receipt, transactionId: null }),
  );
  expect(boundary.link.mock.calls[0]).toEqual(boundary.link.mock.calls[1]);
  expect(boundary.link.mock.calls[0]).toEqual(["studio", receipt.id, row.id, null]);
});
