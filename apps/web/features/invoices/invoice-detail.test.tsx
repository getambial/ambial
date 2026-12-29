// @vitest-environment jsdom

import type { BillingParty, InvoiceTerms } from "@ambial/core/invoices";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { InvoiceRecord } from "@/lib/invoices";
import type { InvoiceActions } from "./invoice-actions";
import { InvoiceDetail } from "./invoice-detail";

const previousSeller: BillingParty = {
  name: "Synthetic company",
  email: "seller@example.test",
  addressLine1: "1 Example Road",
  addressLine2: "",
  city: "London",
  postalCode: "E1 1AA",
  country: "UK",
  paymentInstructions: "Previous bank account",
  paymentTermsDays: 14,
};
const currentSeller = {
  ...previousSeller,
  paymentInstructions: "Current bank account",
  paymentTermsDays: 30,
};
const terms: InvoiceTerms = {
  customer: "Synthetic customer",
  description: "Consulting",
  amount: "10.00",
  currency: "GBP",
  issueDate: "2026-12-03",
  dueDate: "2026-12-17",
  seller: previousSeller,
  sections: [
    {
      id: "services",
      title: "Services",
      lines: [{ id: "line", description: "Consulting", quantity: "1", rate: "10.00", unit: "" }],
    },
  ],
};
const record: InvoiceRecord = {
  id: "draft-one",
  companyId: "company-one",
  number: null,
  version: 1,
  shareToken: null,
  invoice: terms,
  createdAt: "2026-12-03T00:00:00Z",
  updatedAt: "2026-12-03T00:00:00Z",
};

afterEach(cleanup);

function editor(savedRecord: InvoiceRecord | null = record) {
  const saveDraft = vi.fn(
    async (_id: string | null, _version: number | null, invoice: InvoiceTerms) => ({
      data: { ...record, version: 2, invoice },
    }),
  );
  const saveSeller = vi.fn();
  const actions: InvoiceActions = {
    saveDraft,
    saveCustomer: vi.fn(),
    issue: vi.fn(),
    ...{ saveSeller },
  };
  render(
    <InvoiceDetail
      record={savedRecord}
      companyName={currentSeller.name}
      customers={[]}
      seller={currentSeller}
      actions={actions}
      onSaved={vi.fn()}
      onCustomerSaved={vi.fn()}
      onCancelNew={vi.fn()}
    />,
  );
  return { saveDraft, saveSeller };
}

function firstButton(name: string) {
  const button = screen.getAllByRole("button", { name })[0];
  if (!button) throw new Error(`Missing ${name} button.`);
  return button;
}

async function editSeller(name: string) {
  const summary = screen.getByText("From").closest("summary");
  if (!summary) throw new Error("Missing seller disclosure.");
  fireEvent.click(summary);
  fireEvent.click(screen.getByRole("button", { name: "Edit seller" }));
  const dialog = screen.getByRole("dialog", { name: "Edit seller" });
  expect((within(dialog).getByLabelText("Name") as HTMLInputElement).value).toBe(
    previousSeller.name,
  );
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: name } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save details" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

it("keeps seller edits in the draft and discards them when edits are cancelled", async () => {
  const { saveDraft, saveSeller } = editor();
  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  await editSeller("Invoice-specific name");
  expect(saveSeller).not.toHaveBeenCalled();
  expect(saveDraft).not.toHaveBeenCalled();
  fireEvent.click(firstButton("Cancel edits"));
  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  await editSeller("Saved invoice name");
  fireEvent.click(firstButton("Save draft"));
  await waitFor(() => expect(saveDraft).toHaveBeenCalledOnce());
  expect(saveDraft.mock.calls[0]?.[2].seller).toEqual({
    ...previousSeller,
    name: "Saved invoice name",
  });
  expect(saveSeller).not.toHaveBeenCalled();
});

it("uses current company billing details only when requested for an existing draft", async () => {
  const { saveDraft } = editor();
  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  fireEvent.click(screen.getByRole("button", { name: "Use current company billing details" }));
  fireEvent.click(firstButton("Save draft"));
  await waitFor(() => expect(saveDraft).toHaveBeenCalledOnce());
  expect(saveDraft.mock.calls[0]?.[2].seller).toEqual(currentSeller);
});

it("shows a paid invoice and links to its source transaction within the company", () => {
  editor({
    ...record,
    number: "INV-001",
    invoice: {
      ...terms,
      issuedAt: "2026-12-03T00:00:00Z",
      payment: { lineId: "payment-one", approvedAt: "2026-12-04T00:00:00Z" },
    },
  });
  expect(screen.getByText("Paid")).toBeTruthy();
  expect(screen.getByRole("link", { name: "View payment transaction" }).getAttribute("href")).toBe(
    "/app/companies/company-one/transactions?item=payment-one",
  );
  expect(screen.queryByRole("button", { name: "Edit draft" })).toBeNull();
});

it("keeps an issued invoice without a matched payment issued", () => {
  editor({ ...record, invoice: { ...terms, issuedAt: "2026-12-03T00:00:00Z" } });
  expect(screen.getByText("Issued")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "View payment transaction" })).toBeNull();
});
