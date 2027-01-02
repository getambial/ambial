import type { BillingCustomer, BillingParty, Invoice } from "@ambial/core/invoices";

export type InvoiceVoidInfo = {
  reason: string;
  voidedAt: string;
  voidedByName: string;
};

export type InvoiceCreditNoteInfo = {
  id: string;
  number: string;
  issueDate: string;
  reason: string;
  shareToken: string;
  issuedAt: string;
  issuedByName: string;
};

export type InvoiceEmailDocumentKind = "invoice" | "credit_note";

export type InvoiceEmailDeliveryRecord = {
  id: string;
  invoiceId: string;
  creditNoteId: string | null;
  documentKind: InvoiceEmailDocumentKind;
  documentNumber: string;
  recipientEmail: string;
  subject: string;
  messageNote: string | null;
  status: "sent" | "failed";
  provider: "smtp" | "resend";
  errorMessage: string | null;
  sentByName: string;
  sentAt: string;
};

export type InvoiceRecord = {
  id: string;
  companyId: string;
  version: number;
  number: string | null;
  invoice: Invoice;
  shareToken: string | null;
  voided?: InvoiceVoidInfo | null;
  creditNote?: InvoiceCreditNoteInfo | null;
  createdAt: string;
  updatedAt: string;
};

export type InvoiceSummary = Pick<InvoiceRecord, "id" | "number" | "voided" | "creditNote"> & {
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

export type PublicCreditNote = {
  number: string;
  originalInvoiceNumber: string;
  originalIssueDate: string;
  issueDate: string;
  reason: string;
  invoice: Invoice;
  companyName: string;
};

export function publicInvoicePath(shareToken: string): string {
  return `/invoice/${shareToken}`;
}

export function publicInvoicePdfPath(shareToken: string): string {
  return `/invoice/${shareToken}/pdf`;
}

export function publicCreditNotePath(shareToken: string): string {
  return `/credit-note/${shareToken}`;
}

export function publicCreditNotePdfPath(shareToken: string): string {
  return `/credit-note/${shareToken}/pdf`;
}
