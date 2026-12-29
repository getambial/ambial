import "server-only";

import { getDatabase } from "../database";
import { getReceiptBlobStore } from "./blob-store";
import { receiptStore } from "./store";

export { ReceiptError } from "./receipt-error";

function store() {
  return receiptStore(getDatabase(), getReceiptBlobStore());
}

export function listReceipts(userId: string, companyId: string) {
  return store().listReceipts(userId, companyId);
}
export function uploadReceipt(userId: string, companyId: string, file: File) {
  return store().uploadReceipt(userId, companyId, file);
}
export function readReceiptFile(userId: string, companyId: string, receiptId: string) {
  return store().readReceiptFile(userId, companyId, receiptId);
}
export function setReceiptLink(
  userId: string,
  companyId: string,
  receiptId: string,
  expectedTransactionId: string | null,
  transactionId: string | null,
) {
  return store().setReceiptLink(userId, companyId, receiptId, expectedTransactionId, transactionId);
}

export function attachPersonalReceipt(
  userId: string,
  companyId: string,
  receiptId: string,
  expenseId: string,
) {
  return store().attachPersonalReceipt(userId, companyId, receiptId, expenseId);
}

export function unlinkPersonalReceipt(
  userId: string,
  companyId: string,
  receiptId: string,
  expenseId: string,
) {
  return store().unlinkPersonalReceipt(userId, companyId, receiptId, expenseId);
}
