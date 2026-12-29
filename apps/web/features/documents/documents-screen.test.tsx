// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

it("keeps successful uploads and surfaces the failed filename when uploading a batch of receipts", async () => {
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
    .mockRejectedValueOnce(new Error("upload-failed"));
  render(
    <ShellProvider value={{ company, companies: [company], email: "owner@example.test" }}>
      <DocumentsScreen receipts={[]} transactions={[]} />
    </ShellProvider>,
  );
  fireEvent.change(screen.getByLabelText("Receipt files"), { target: { files: [first, second] } });
  await waitFor(() => expect(boundary.refresh).toHaveBeenCalledOnce());
  expect(screen.getByRole("alert").textContent).toContain("second.pdf");
  expect(boundary.upload.mock.calls).toEqual([
    ["studio", first],
    ["studio", second],
  ]);
});
