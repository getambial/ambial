import "server-only";

import type { BillingCustomer, BillingParty, InvoiceTerms } from "@ambial/core/invoices";
import { getDatabase } from "./database";
import { invoiceStore } from "./invoice-store";

export { InvoiceStoreError } from "./invoice-store";

export function loadSeller(userId: string, companyId: string) {
  return invoiceStore(getDatabase()).loadSeller(userId, companyId);
}

export function loadEditorDefaults(userId: string, companyId: string) {
  return invoiceStore(getDatabase()).loadEditorDefaults(userId, companyId);
}

export function listInvoices(userId: string, companyId: string) {
  return invoiceStore(getDatabase()).listInvoices(userId, companyId);
}

export function loadInvoice(userId: string, companyId: string, id: string) {
  return invoiceStore(getDatabase()).loadInvoice(userId, companyId, id);
}

export function createDraft(
  userId: string,
  companyId: string,
  terms: InvoiceTerms,
  draftId?: string,
) {
  return invoiceStore(getDatabase()).createDraft(userId, companyId, terms, draftId);
}

export function saveDraft(
  userId: string,
  companyId: string,
  id: string,
  version: number,
  terms: InvoiceTerms,
) {
  return invoiceStore(getDatabase()).saveDraft(userId, companyId, id, version, terms);
}

export function issue(
  userId: string,
  companyId: string,
  id: string,
  version: number,
  expected: InvoiceTerms,
) {
  return invoiceStore(getDatabase()).issue(userId, companyId, id, version, expected);
}

export function voidInvoice(
  userId: string,
  companyId: string,
  id: string,
  version: number,
  reason: string,
) {
  return invoiceStore(getDatabase()).voidInvoice(userId, companyId, id, version, reason);
}

export function issueCreditNote(
  userId: string,
  companyId: string,
  invoiceId: string,
  version: number,
  input: { issueDate: string; reason: string },
) {
  return invoiceStore(getDatabase()).issueCreditNote(userId, companyId, invoiceId, version, input);
}

export function saveCustomer(userId: string, companyId: string, customer: BillingCustomer) {
  return invoiceStore(getDatabase()).saveCustomer(userId, companyId, customer);
}

export function saveSeller(userId: string, companyId: string, seller: BillingParty) {
  return invoiceStore(getDatabase()).saveSeller(userId, companyId, seller);
}

export function getPublicInvoice(token: string) {
  return invoiceStore(getDatabase()).getPublicInvoice(token);
}

export function getPublicCreditNote(token: string) {
  return invoiceStore(getDatabase()).getPublicCreditNote(token);
}
