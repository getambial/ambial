import { expect, it, vi } from "vitest";
import { listInvoiceEmailDeliveries } from "@/server/email";
import { listInvoices, loadEditorDefaults, loadInvoice } from "@/server/invoices";
import InvoicesPage from "./page";

vi.mock("@/features/invoices/invoices-screen", () => ({ InvoicesScreen: () => null }));
vi.mock("./actions", () => ({
  saveDraftAction: vi.fn(),
  saveCustomerAction: vi.fn(),
  issueInvoiceAction: vi.fn(),
  voidInvoiceAction: vi.fn(),
  issueCreditNoteAction: vi.fn(),
  sendInvoiceEmailAction: vi.fn(),
}));
vi.mock("@/server/session", () => ({ getUser: async () => ({ id: "founder" }) }));
vi.mock("@/server/companies", () => ({
  getCompany: async () => ({ id: "studio", name: "Studio" }),
}));
vi.mock("@/server/email", () => ({
  getEmailAvailability: () => ({ configured: true, provider: "resend" }),
  listInvoiceEmailDeliveries: vi.fn(async () => []),
}));
vi.mock("@/server/invoices", () => ({
  listInvoices: vi.fn(async () => []),
  loadEditorDefaults: vi.fn(async () => ({ seller: null, customers: [] })),
  loadInvoice: vi.fn(async () => null),
}));

it("loads summaries for the list, billing defaults for a new draft and only the requested invoice for detail", async () => {
  const params = Promise.resolve({ companyId: "studio" });
  await InvoicesPage({ params, searchParams: Promise.resolve({}) });
  expect(listInvoices).toHaveBeenCalledExactlyOnceWith("founder", "studio");
  expect(loadEditorDefaults).not.toHaveBeenCalled();
  expect(loadInvoice).not.toHaveBeenCalled();
  expect(listInvoiceEmailDeliveries).not.toHaveBeenCalled();

  await InvoicesPage({ params, searchParams: Promise.resolve({ invoice: "new" }) });
  expect(loadEditorDefaults).toHaveBeenCalledExactlyOnceWith("founder", "studio");
  expect(loadInvoice).not.toHaveBeenCalled();
  expect(listInvoiceEmailDeliveries).not.toHaveBeenCalled();

  await InvoicesPage({ params, searchParams: Promise.resolve({ invoice: "draft-id" }) });
  expect(loadInvoice).toHaveBeenCalledExactlyOnceWith("founder", "studio", "draft-id");
  expect(listInvoiceEmailDeliveries).toHaveBeenCalledExactlyOnceWith(
    "founder",
    "studio",
    "draft-id",
  );
  expect(listInvoices).toHaveBeenCalledTimes(1);
});
