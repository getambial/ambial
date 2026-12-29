// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { InvoiceRecord, InvoiceSummary } from "@/lib/invoices";
import { InvoicesScreen } from "./invoices-screen";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("@/features/shell/company-page", () => ({
  CompanyPage: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

afterEach(cleanup);

it("shows Paid only for invoices with a matched payment in the private list", () => {
  const invoice: InvoiceSummary["invoice"] = {
    customer: "Synthetic customer",
    description: "Consulting",
    amount: "10.00",
    currency: "GBP",
    issueDate: "2026-12-03",
    dueDate: "2026-12-17",
  };
  render(
    <InvoicesScreen
      companyId="company-one"
      companyName="Synthetic company"
      invoices={[
        { id: "draft", number: null, invoice },
        { id: "issued", number: "INV-001", invoice: { ...invoice, issuedAt: "2026-12-03" } },
        {
          id: "paid",
          number: "INV-002",
          invoice: {
            ...invoice,
            issuedAt: "2026-12-03",
            payment: { lineId: "payment-one", approvedAt: "2026-12-04" },
          },
        },
      ]}
      defaults={null}
      selected={undefined}
      selectedInvoice={null}
      actions={{ saveDraft: vi.fn(), saveCustomer: vi.fn(), issue: vi.fn() }}
    />,
  );
  const table = within(screen.getByRole("table", { name: "Invoices" }));
  expect(within(table.getByRole("row", { name: /Draft/ })).getByText("Draft")).toBeTruthy();
  expect(within(table.getByRole("row", { name: /INV-001/ })).getByText("Issued")).toBeTruthy();
  expect(within(table.getByRole("row", { name: /INV-002/ })).getByText("Paid")).toBeTruthy();
});

it("uses a refreshed payment match when a locally saved invoice has the same version", async () => {
  const record: InvoiceRecord = {
    id: "invoice-one",
    companyId: "company-one",
    number: null,
    version: 1,
    shareToken: null,
    createdAt: "2026-12-03",
    updatedAt: "2026-12-03",
    invoice: {
      customer: "Synthetic customer",
      description: "Consulting",
      amount: "10.00",
      currency: "GBP",
      issueDate: "2026-12-03",
      dueDate: "2026-12-17",
    },
  };
  const saved = { ...record, version: 2 };
  const props = {
    companyId: record.companyId,
    companyName: "Synthetic company",
    invoices: [],
    defaults: null,
    selected: record.id,
    selectedInvoice: record,
    actions: {
      saveDraft: vi.fn(async () => ({ data: saved })),
      saveCustomer: vi.fn(),
      issue: vi.fn(),
    },
  };
  const view = render(<InvoicesScreen {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  const saveButton = screen.getAllByRole("button", { name: "Save draft" })[0];
  if (!saveButton) throw new Error("Missing save button.");
  fireEvent.click(saveButton);
  await waitFor(() => expect(screen.getByText("Draft saved.")).toBeTruthy());
  view.rerender(
    <InvoicesScreen
      {...props}
      selectedInvoice={{
        ...saved,
        number: "INV-001",
        invoice: {
          ...saved.invoice,
          issuedAt: "2026-12-03",
          payment: { lineId: "payment-one", approvedAt: "2026-12-04" },
        },
      }}
    />,
  );
  expect(screen.getByText("Paid")).toBeTruthy();
  expect(screen.getByRole("link", { name: "View payment transaction" })).toBeTruthy();
});

it("filters invoices by search term and status", () => {
  const base: InvoiceSummary["invoice"] = {
    customer: "North Studio",
    description: "Design sprint",
    amount: "120.00",
    currency: "GBP",
    issueDate: "2026-12-03",
    dueDate: "2026-12-17",
  };
  render(
    <InvoicesScreen
      companyId="company-one"
      companyName="Synthetic company"
      invoices={[
        { id: "draft", number: null, invoice: base },
        {
          id: "paid",
          number: "INV-002",
          invoice: {
            ...base,
            customer: "Bright Labs",
            issuedAt: "2026-12-03",
            payment: { lineId: "payment-one", approvedAt: "2026-12-04" },
          },
        },
      ]}
      defaults={null}
      selected={undefined}
      selectedInvoice={null}
      actions={{ saveDraft: vi.fn(), saveCustomer: vi.fn(), issue: vi.fn() }}
    />,
  );
  fireEvent.change(screen.getByRole("searchbox", { name: "Search invoices" }), {
    target: { value: "Bright" },
  });
  expect(screen.getByText("Bright Labs")).toBeTruthy();
  expect(screen.queryByText("North Studio")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Status" }), {
    target: { value: "draft" },
  });
  expect(screen.getByText("No invoices match these filters")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByText("North Studio")).toBeTruthy();
  expect(screen.getByText("Bright Labs")).toBeTruthy();
});
