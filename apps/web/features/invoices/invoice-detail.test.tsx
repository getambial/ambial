// @vitest-environment jsdom

import type { BillingParty, InvoiceTerms } from "@ambial/core/invoices";
import { ukVatRates } from "@ambial/countries/gb";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShellProvider } from "@/features/shell/shell-context";
import type { InvoiceRecord } from "@/lib/invoices";
import { toInvoiceLineTax } from "@/lib/vat";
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

it("keeps seller edits scoped to the draft and discards them when edits are cancelled", async () => {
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

it("applies current company billing details only when explicitly requested on an existing draft", async () => {
  const { saveDraft } = editor();
  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  fireEvent.click(screen.getByRole("button", { name: "Use current company billing details" }));
  fireEvent.click(firstButton("Save draft"));
  await waitFor(() => expect(saveDraft).toHaveBeenCalledOnce());
  expect(saveDraft.mock.calls[0]?.[2].seller).toEqual(currentSeller);
});

const taxedDraft: InvoiceRecord = {
  ...record,
  id: "draft-vat",
  invoice: {
    ...terms,
    issueDate: "2026-06-15",
    dueDate: "2026-06-30",
    amount: "120.00",
    sections: [
      {
        id: "services",
        title: "Services",
        lines: [
          {
            id: "line-1",
            description: "Advisory",
            quantity: "1",
            rate: "100.00",
            unit: "day",
            tax: toInvoiceLineTax(ukVatRates.standard20),
          },
        ],
      },
    ],
  },
};

it("keeps gross total and allows explicit VAT removal when editing a taxed draft after deregistration", async () => {
  const saveDraft = vi.fn(
    async (_id: string | null, _version: number | null, invoice: InvoiceTerms) => ({
      data: { ...taxedDraft, version: 2, invoice },
    }),
  );
  const company = {
    id: "company-one",
    name: currentSeller.name,
    businessProfile: { countryCode: "GB", businessType: "limited-company" },
    vatSettings: { registered: false, effectiveFrom: null },
  } as const;
  render(
    <ShellProvider value={{ company, companies: [company], email: "owner@example.test" }}>
      <InvoiceDetail
        record={taxedDraft}
        companyName={currentSeller.name}
        customers={[]}
        seller={currentSeller}
        vatRates={[]}
        actions={{ saveDraft, saveCustomer: vi.fn(), issue: vi.fn() }}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  // Existing tax stays visible with true gross total (£120.00), not misleading £100.00 net-only.
  expect(screen.getAllByText(/£120\.00/).length).toBeGreaterThan(0);
  const removeBtn = screen.getByRole("button", { name: "Remove VAT from all lines" });
  fireEvent.click(removeBtn);

  expect(screen.queryByRole("button", { name: "Remove VAT from all lines" })).toBeNull();
  expect(screen.queryAllByText(/£120\.00/)).toHaveLength(0);
  expect(screen.getAllByText(/£100\.00/).length).toBeGreaterThan(0);
  fireEvent.click(firstButton("Save draft"));
  await waitFor(() => expect(saveDraft).toHaveBeenCalledOnce());
  const savedLines = saveDraft.mock.calls[0]?.[2].sections?.[0]?.lines ?? [];
  expect(savedLines).toHaveLength(1);
  expect(savedLines[0]?.description).toBe("Advisory");
  expect(savedLines[0]?.tax).toBeUndefined();
});

it("updates VAT eligibility across the registration date boundary when editing issue date", async () => {
  const saveDraft = vi.fn(
    async (_id: string | null, _version: number | null, invoice: InvoiceTerms) => ({
      data: { ...taxedDraft, version: 2, invoice },
    }),
  );
  const company = {
    id: "company-one",
    name: currentSeller.name,
    businessProfile: { countryCode: "GB", businessType: "limited-company" },
    vatSettings: { registered: true, effectiveFrom: "2026-06-01" },
  } as const;
  render(
    <ShellProvider value={{ company, companies: [company], email: "owner@example.test" }}>
      <InvoiceDetail
        record={taxedDraft}
        companyName={currentSeller.name}
        customers={[]}
        seller={currentSeller}
        vatRates={[ukVatRates.standard20, ukVatRates.zero]}
        actions={{ saveDraft, saveCustomer: vi.fn(), issue: vi.fn() }}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  expect(screen.queryByRole("button", { name: "Remove VAT from all lines" })).toBeNull();

  // Move issue date before VAT registration effectiveFrom -> ineligibility banner appears.
  const issueDateInput = screen.getByLabelText("Date") as HTMLInputElement;
  fireEvent.change(issueDateInput, { target: { value: "2026-05-15" } });
  const removeBtn = screen.getByRole("button", { name: "Remove VAT from all lines" });
  expect(screen.getAllByText(/£120\.00/).length).toBeGreaterThan(0);

  // Strip VAT for the pre-registration invoice.
  fireEvent.click(removeBtn);
  expect(screen.queryByRole("button", { name: "Remove VAT from all lines" })).toBeNull();

  // Moving issue date back into the registered period restores VAT rate selection without crashing.
  fireEvent.change(issueDateInput, { target: { value: "2026-06-15" } });
  expect(screen.getByLabelText(/VAT/)).toBeTruthy();
});

it("keeps per-line VAT selectors visible on ineligible drafts and flags mixed-tax totals as incomplete instead of dropping VAT", () => {
  const twoLineTaxedDraft: InvoiceRecord = {
    ...taxedDraft,
    id: "draft-two-vat-lines",
    invoice: {
      ...taxedDraft.invoice,
      amount: "240.00",
      sections: [
        {
          id: "services",
          title: "Services",
          lines: [
            {
              id: "line-1",
              description: "Design",
              quantity: "1",
              rate: "100.00",
              unit: "day",
              tax: toInvoiceLineTax(ukVatRates.standard20),
            },
            {
              id: "line-2",
              description: "Build",
              quantity: "1",
              rate: "100.00",
              unit: "day",
              tax: toInvoiceLineTax(ukVatRates.standard20),
            },
          ],
        },
      ],
    },
  };
  const company = {
    id: "company-one",
    name: currentSeller.name,
    businessProfile: { countryCode: "GB", businessType: "limited-company" },
    vatSettings: { registered: false, effectiveFrom: null },
  } as const;
  render(
    <ShellProvider value={{ company, companies: [company], email: "owner@example.test" }}>
      <InvoiceDetail
        record={twoLineTaxedDraft}
        companyName={currentSeller.name}
        customers={[]}
        seller={currentSeller}
        vatRates={[]}
        actions={{ saveDraft: vi.fn(), saveCustomer: vi.fn(), issue: vi.fn() }}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  const vatSelects = screen.getAllByLabelText(/VAT/) as HTMLSelectElement[];
  expect(vatSelects).toHaveLength(2);
  const [firstVatSelect, secondVatSelect] = vatSelects;
  if (!firstVatSelect || !secondVatSelect) throw new Error("Expected two VAT selectors");
  expect(screen.getByRole("status", { name: "Invoice total" }).textContent).toContain("£240.00");

  // Removing VAT from only one line creates a mixed-tax state -> must report Incomplete, NOT £200.00!
  fireEvent.change(firstVatSelect, { target: { value: "" } });
  expect(screen.getByRole("status", { name: "Invoice total" }).textContent).toBe("Incomplete");
  expect(
    screen.getByText(/Choose a VAT rate for every line, or remove VAT from all lines/),
  ).toBeTruthy();

  // Removing VAT from the remaining line restores the valid untaxed £200.00 total.
  fireEvent.change(secondVatSelect, { target: { value: "" } });
  expect(screen.getByRole("status", { name: "Invoice total" }).textContent).toContain("£200.00");
  expect(screen.queryByRole("button", { name: "Remove VAT from all lines" })).toBeNull();
});

it("rescales losslessly representable rates on currency switch while leaving incompatible decimals invalid for correction", () => {
  const { saveDraft } = editor();
  fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
  const currencySelect = screen.getByLabelText("Currency") as HTMLSelectElement;
  const rateInput = screen.getByLabelText(/Rate/) as HTMLInputElement;

  // GBP 10.00 -> JPY 10 (exact rescale, valid total ¥10 JPY)
  expect(rateInput.value).toBe("10.00");
  fireEvent.change(currencySelect, { target: { value: "JPY" } });
  expect(rateInput.value).toBe("10");
  expect(screen.getByRole("status", { name: "Invoice total" }).textContent).toContain("¥10");

  // JPY 10 -> KWD 10.000 -> edit to 12.340 -> GBP 12.34 (lossless rescale)
  fireEvent.change(currencySelect, { target: { value: "KWD" } });
  expect(rateInput.value).toBe("10.000");
  fireEvent.change(rateInput, { target: { value: "12.340" } });
  fireEvent.change(currencySelect, { target: { value: "GBP" } });
  expect(rateInput.value).toBe("12.34");
  expect(screen.getByRole("status", { name: "Invoice total" }).textContent).toContain("£12.34");

  // GBP 12.34 -> JPY keeps "12.34" untouched (incompatible non-zero decimals -> Incomplete total!)
  fireEvent.change(currencySelect, { target: { value: "JPY" } });
  expect(rateInput.value).toBe("12.34");
  expect(screen.getByRole("status", { name: "Invoice total" }).textContent).toBe("Incomplete");
  expect(saveDraft).not.toHaveBeenCalled();
});
