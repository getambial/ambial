// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Receipt } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { TransactionReceipts } from "./transaction-receipts";

const boundary = vi.hoisted(() => ({ upload: vi.fn(), link: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: boundary.refresh }) }));
vi.mock("@/features/documents/receipt-client", () => ({
  uploadReceipt: boundary.upload,
  setReceiptLink: boundary.link,
  receiptFileUrl: () => "/synthetic-receipt",
}));
vi.mock("@/features/documents/receipt-preview", () => ({
  ReceiptPreview: ({ receipt }: { receipt: Receipt }) => <p>Preview {receipt.fileName}</p>,
}));
const amount = { currency: "GBP", minorUnits: "-7500" } as const;
const row: ImportedStatementRow = {
  id: "transaction",
  transactionId: "source",
  provider: "revolut",
  evidenceHash: "evidence",
  rowNumber: 2,
  account: "Main GBP",
  type: "TRANSFER",
  completedDate: "2026-12-03",
  description: "Contractor",
  reference: "",
  amount,
  paymentAmount: amount,
  originalAmount: amount,
  fee: { currency: "GBP", minorUnits: "0" },
  balance: { currency: "GBP", minorUnits: "2500" },
  exchangeRate: null,
  importedAt: "2026-12-04",
  expenseCategory: "professional",
  expenseCategoryName: "Professional fees",
  expenseDescription: null,
  expenseAmount: { currency: "GBP", minorUnits: "7500" },
  reviewable: false,
};
const receipt: Receipt = {
  id: "receipt",
  fileName: "contractor.pdf",
  contentType: "application/pdf",
  uploadedAt: "2026-12-04",
  transactionId: null,
};
function ui(receipts: Receipt[] = []) {
  return (
    <TransactionReceipts
      companyId="company"
      companyName="Example Studio"
      row={row}
      receipts={receipts}
    />
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("uploads a receipt and links it to an approved expense only after review", async () => {
  boundary.upload.mockResolvedValue(receipt);
  boundary.link.mockResolvedValue(undefined);
  const page = render(ui());
  const file = new File(["%PDF-1.7"], "contractor.pdf", { type: "application/pdf" });
  fireEvent.change(screen.getByLabelText("Upload receipt"), { target: { files: [file] } });
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("Preview contractor.pdf")).toBeTruthy();
  expect(dialog.getByText("Contractor")).toBeTruthy();
  expect(dialog.getByText("−£75.00 GBP")).toBeTruthy();
  expect(boundary.link).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Link receipt" }));
  await screen.findByText("Receipt linked.");
  expect(boundary.upload).toHaveBeenCalledExactlyOnceWith("company", file);
  expect(boundary.link).toHaveBeenCalledExactlyOnceWith("company", "receipt", null, "transaction");
  page.rerender(ui([{ ...receipt, transactionId: row.id }]));
  expect(screen.getByRole("link", { name: "Open receipt" }).getAttribute("href")).toBe(
    "/app/companies/company/documents?document=receipt",
  );
  page.rerender(ui([receipt]));
  expect(screen.getByText("No receipt attached.")).toBeTruthy();
});

it("chooses only unmatched documents and confirms unlinking without deleting the receipt", async () => {
  boundary.link.mockResolvedValue(undefined);
  const page = render(
    ui([
      receipt,
      { ...receipt, id: "elsewhere", fileName: "elsewhere.pdf", transactionId: "other" },
    ]),
  );
  fireEvent.click(screen.getByRole("button", { name: "Choose from Documents" }));
  expect(screen.queryByRole("option", { name: /elsewhere.pdf/ })).toBeNull();
  fireEvent.change(screen.getByLabelText("Unmatched receipt"), { target: { value: receipt.id } });
  fireEvent.click(screen.getByRole("button", { name: "Review receipt link" }));
  fireEvent.click(
    within(await screen.findByRole("dialog")).getByRole("button", { name: "Link receipt" }),
  );
  await screen.findByText("Receipt linked.");
  page.rerender(ui([{ ...receipt, transactionId: row.id }]));
  fireEvent.click(screen.getByRole("button", { name: "Unlink receipt" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(boundary.link).toHaveBeenCalledTimes(1);
  fireEvent.click(dialog.getByRole("button", { name: "Unlink receipt" }));
  await screen.findByText("Receipt unlinked.");
  expect(boundary.link).toHaveBeenLastCalledWith("company", "receipt", "transaction", null);
  page.rerender(ui([receipt]));
  expect(screen.getByText("No receipt attached.")).toBeTruthy();
});
