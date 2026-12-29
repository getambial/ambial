import type { BillingCustomer, BillingParty, Invoice } from "@ambial/core/invoices";

export type InvoiceVoidInfo = {
  reason: string;
  voidedAt: string;
  voidedByName: string;
};

export type InvoiceRecord = {
  id: string;
  companyId: string;
  version: number;
  number: string | null;
  invoice: Invoice;
  shareToken: string | null;
  voided?: InvoiceVoidInfo | null;
  createdAt: string;
  updatedAt: string;
};

export type InvoiceSummary = Pick<InvoiceRecord, "id" | "number" | "voided"> & {
  invoice: Pick<
    Invoice,
    | "customer"
    | "description"
    | "amount"
    | "currency"
    | "issueDate"
    | "dueDate"
    | "issuedAt"
    | "payment"
  >;
};

export type InvoiceEditorDefaults = {
  customers: BillingCustomer[];
  seller: BillingParty | null;
};

export type IssuedInvoice = { number: string; invoice: Invoice; companyName: string };
