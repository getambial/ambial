import { expect, it, vi } from "vitest";
import { listInvoiceEmailDeliveries } from "@/server/email";
import { listInvoices, loadEditorDefaults, loadInvoice } from "@/server/invoices";
import { listRecurringSchedules } from "@/server/recurring-invoices";
import InvoicesPage from "./page";

vi.mock("@/features/invoices/invoices-screen", () => ({ InvoicesScreen: () => null }));
vi.mock("./actions", () => ({
  saveDraftAction: vi.fn(),
  saveCustomerAction: vi.fn(),
  issueInvoiceAction: vi.fn(),
  voidInvoiceAction: vi.fn(),
  issueCreditNoteAction: vi.fn(),
  sendInvoiceEmailAction: vi.fn(),
  createRecurringAction: vi.fn(),
  updateRecurringAction: vi.fn(),
  setRecurringStatusAction: vi.fn(),
  deleteRecurringAction: vi.fn(),
  runRecurringAction: vi.fn(),
  runDueRecurringAction: vi.fn(),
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
vi.mock("@/server/recurring-invoices", () => ({
  listRecurringSchedules: vi.fn(async () => []),
}));

it("loads summaries and recurring schedules for the list, billing defaults for a new draft or recurring tab, and only the requested invoice for detail", async () => {
  const params = Promise.resolve({ companyId: "studio" });
  await InvoicesPage({ params, searchParams: Promise.resolve({}) });
  expect(listInvoices).toHaveBeenCalledExactlyOnceWith("founder", "studio");
  expect(listRecurringSchedules).toHaveBeenCalledExactlyOnceWith("founder", "studio");
  expect(loadEditorDefaults).not.toHaveBeenCalled();
  expect(loadInvoice).not.toHaveBeenCalled();
  expect(listInvoiceEmailDeliveries).not.toHaveBeenCalled();

  await InvoicesPage({ params, searchParams: Promise.resolve({ tab: "recurring" }) });
  expect(loadEditorDefaults).toHaveBeenCalledTimes(1);

  await InvoicesPage({ params, searchParams: Promise.resolve({ invoice: "new" }) });
  expect(loadEditorDefaults).toHaveBeenCalledTimes(2);
  expect(loadInvoice).not.toHaveBeenCalled();
  expect(listInvoiceEmailDeliveries).not.toHaveBeenCalled();

  await InvoicesPage({ params, searchParams: Promise.resolve({ invoice: "draft-id" }) });
  expect(loadInvoice).toHaveBeenCalledExactlyOnceWith("founder", "studio", "draft-id");
  expect(listInvoiceEmailDeliveries).toHaveBeenCalledExactlyOnceWith(
    "founder",
    "studio",
    "draft-id",
  );
  expect(listInvoices).toHaveBeenCalledTimes(2);
});
