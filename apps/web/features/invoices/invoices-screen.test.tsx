// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { InvoiceRecord, InvoiceSummary } from "@/lib/invoices";
import { InvoicesScreen } from "./invoices-screen";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("@/features/shell/company-page", () => ({
  CompanyPage: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

afterEach(cleanup);

it("prefers refreshed server state over a locally saved invoice of the same version", async () => {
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
  const saveDraft = vi.fn(async () => ({ data: saved }));
  const props = {
    companyId: record.companyId,
    companyName: "Synthetic company",
    invoices: [],
    defaults: null,
    selected: record.id,
    selectedInvoice: record,
    actions: { saveDraft, saveCustomer: vi.fn(), issue: vi.fn() },
  };
  const view = render(<InvoicesScreen {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  const saveButton = screen.getAllByRole("button", { name: "Save draft" })[0];
  if (!saveButton) throw new Error("Missing save button.");
  fireEvent.click(saveButton);
  await waitFor(() => expect(saveDraft).toHaveBeenCalledOnce());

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
  expect(screen.getByRole("link", { name: "View payment transaction" }).getAttribute("href")).toBe(
    "/app/companies/company-one/transactions?item=payment-one",
  );
  expect(screen.queryByRole("button", { name: "Edit draft" })).toBeNull();
});

it("filters invoices by search term and status and restores all rows on clear", () => {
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
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Bright" } });
  expect(screen.getAllByRole("row")).toHaveLength(2);
  expect(screen.queryByText("North Studio")).toBeNull();

  fireEvent.change(screen.getByRole("combobox"), { target: { value: "draft" } });
  expect(screen.queryByRole("table")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getAllByRole("row")).toHaveLength(3);
});
