import "server-only";

import type { ReceiptMetadataUpdateInput } from "../../lib/receipts";
import { getDatabase } from "../database";
import { getReceiptBlobStore } from "./blob-store";
import { type ReceiptBatchLinkPair, receiptStore } from "./store";

export { ReceiptError } from "./receipt-error";
export type { ReceiptBatchLinkPair } from "./store";

function store() {
  return receiptStore(getDatabase(), getReceiptBlobStore());
}

export function listReceipts(userId: string, companyId: string) {
  return store().listReceipts(userId, companyId);
}
export function listReceiptMatchDismissals(userId: string, companyId: string) {
  return store().listReceiptMatchDismissals(userId, companyId);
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
export function linkReceiptBatch(
  userId: string,
  companyId: string,
  pairs: readonly ReceiptBatchLinkPair[],
) {
  return store().linkReceiptBatch(userId, companyId, pairs);
}
export function dismissReceiptMatch(
  userId: string,
  companyId: string,
  receiptId: string,
  transactionId: string,
) {
  return store().dismissReceiptMatch(userId, companyId, receiptId, transactionId);
}
export function clearReceiptMatchDismissals(userId: string, companyId: string, receiptId: string) {
  return store().clearReceiptMatchDismissals(userId, companyId, receiptId);
}
export function updateReceiptMetadata(
  userId: string,
  companyId: string,
  receiptId: string,
  input: ReceiptMetadataUpdateInput,
) {
  return store().updateReceiptMetadata(userId, companyId, receiptId, input);
}
export function rescanReceiptMetadata(userId: string, companyId: string, receiptId: string) {
  return store().rescanReceiptMetadata(userId, companyId, receiptId);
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
