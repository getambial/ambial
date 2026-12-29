// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShellProvider } from "@/features/shell/shell-context";
import { DocumentsScreen } from "./documents-screen";

const boundary = vi.hoisted(() => ({
  upload: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn(),
  attach: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  attachPersonalReceiptAction: boundary.attach,
}));
vi.mock("./receipt-client", () => ({
  uploadReceipt: boundary.upload,
  receiptFileUrl: () => "/original.pdf",
  setReceiptLink: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: boundary.refresh, replace: boundary.replace }),
  usePathname: () => "/app/companies/studio/documents",
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/features/personal-expenses/personal-expense-dialog", () => ({
  PersonalExpenseDialog: ({ receipt }: { receipt: { fileName: string } }) => (
    <p>Personal form for {receipt.fileName}</p>
  ),
}));
const company = { id: "studio", name: "Example Studio" };
beforeEach(() => {
  window.history.replaceState(null, "", "/app/companies/studio/documents");
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps successful uploads and reports the failed file when uploading several receipts", async () => {
  const first = new File(["first"], "first.pdf", { type: "application/pdf" });
  const second = new File(["second"], "second.pdf", { type: "application/pdf" });
  boundary.upload
    .mockResolvedValueOnce({
      id: "one",
      fileName: first.name,
      contentType: first.type,
      uploadedAt: "2026-12-04",
      transactionId: null,
    })
    .mockRejectedValueOnce(new Error("The file could not be uploaded. Try again."));
  render(
    <ShellProvider value={{ company, companies: [company], email: "owner@example.test" }}>
      <DocumentsScreen receipts={[]} transactions={[]} />
    </ShellProvider>,
  );
  fireEvent.change(screen.getByLabelText("Receipt files"), { target: { files: [first, second] } });
  await screen.findByText("1 receipt uploaded.");
  expect(screen.getByRole("alert").textContent).toContain("second.pdf");
  expect(boundary.upload.mock.calls).toEqual([
    ["studio", first],
    ["studio", second],
  ]);
  expect(boundary.refresh).toHaveBeenCalledOnce();
});

it("starts from an unmatched receipt and shows a recorded personal expense as linked", () => {
  window.history.replaceState(null, "", "/app/companies/studio/documents?document=receipt");
  const receipt = {
    id: "receipt",
    fileName: "hosting.pdf",
    contentType: "application/pdf",
    uploadedAt: "2026-12-04",
    transactionId: null,
  };
  const profile = {
    ...company,
    businessProfile: { countryCode: "GB", businessType: "limited-company" } as const,
  };
  const wrap = (personalExpenseId: string | null) => (
    <ShellProvider value={{ company: profile, companies: [company], email: "owner@example.test" }}>
      <DocumentsScreen
        receipts={[{ ...receipt, personalExpenseId }]}
        transactions={[]}
        personalExpenses={[
          {
            id: "expense",
            supplier: "Hosting supplier",
            paidByName: "Founder",
            date: "2026-12-03",
            amount: { currency: "GBP", minorUnits: "2400" },
            category: "subscriptions",
            categoryName: "Subscriptions",
            purpose: "Company website",
          },
        ]}
      />
    </ShellProvider>
  );
  const page = render(wrap(null));
  fireEvent.click(screen.getByRole("button", { name: "I paid personally" }));
  expect(screen.getByText("Personal form for hosting.pdf")).toBeTruthy();
  page.rerender(wrap("expense"));
  expect(screen.getByRole("link", { name: "Open expense" }).getAttribute("href")).toBe(
    "/app/companies/studio/transactions?personalExpense=expense",
  );
  expect(screen.queryByRole("button", { name: "I paid personally" })).toBeNull();
});

it("links an unmatched receipt to a recorded personal expense only after confirmation", async () => {
  window.history.replaceState(null, "", "/app/companies/studio/documents?document=receipt");
  boundary.attach.mockResolvedValue({ success: true });
  render(
    <ShellProvider value={{ company, companies: [company], email: "owner@example.test" }}>
      <DocumentsScreen
        receipts={[
          {
            id: "receipt",
            fileName: "hosting.pdf",
            contentType: "application/pdf",
            uploadedAt: "2026-12-04",
            transactionId: null,
          },
        ]}
        transactions={[]}
        personalExpenses={[
          {
            id: "expense",
            supplier: "Hosting supplier",
            paidByName: "Founder",
            date: "2026-12-03",
            amount: { currency: "GBP", minorUnits: "2400" },
            category: "subscriptions",
            categoryName: "Subscriptions",
            purpose: "Company website",
          },
        ]}
      />
    </ShellProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Link to a recorded expense" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Recorded personal expense" }), {
    target: { value: "expense" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review receipt link" }));
  expect(boundary.attach).not.toHaveBeenCalled();
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("Hosting supplier")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Link receipt" }));
  await screen.findByRole("button", { name: "Link to a recorded expense" });
  expect(boundary.attach).toHaveBeenCalledExactlyOnceWith("studio", "receipt", "expense");
});
