import "server-only";

import type { CsvColumnMapping, CsvDelimiter } from "../../lib/statement-import";
import { getDatabase } from "../database";
import { statementStore } from "./statement-store";

export { StatementImportError } from "./statement-store";

export function inspectStatementCsv(
  userId: string,
  companyId: string,
  input: string,
  delimiter?: CsvDelimiter,
) {
  return statementStore(getDatabase()).inspectCsv(userId, companyId, input, delimiter);
}
export function previewStatement(userId: string, companyId: string, input: string) {
  return statementStore(getDatabase()).preview(userId, companyId, input);
}
export function confirmStatement(
  userId: string,
  companyId: string,
  input: string,
  fileHash: string,
) {
  return statementStore(getDatabase()).confirm(userId, companyId, input, fileHash);
}
export function previewCsvStatement(
  userId: string,
  companyId: string,
  input: string,
  mapping: CsvColumnMapping,
) {
  return statementStore(getDatabase()).previewGenericCsv(userId, companyId, input, mapping);
}
export function confirmCsvStatement(
  userId: string,
  companyId: string,
  input: string,
  mapping: CsvColumnMapping,
  fileHash: string,
) {
  return statementStore(getDatabase()).confirmGenericCsv(
    userId,
    companyId,
    input,
    mapping,
    fileHash,
  );
}
export function listTransactions(userId: string, companyId: string) {
  return statementStore(getDatabase()).listTransactions(userId, companyId);
}
export function listWallets(userId: string, companyId: string) {
  return statementStore(getDatabase()).listWallets(userId, companyId);
}
export function listRecentImports(userId: string, companyId: string) {
  return statementStore(getDatabase()).listRecentImports(userId, companyId);
}
export function listStatementReport(userId: string, companyId: string, from: string, to: string) {
  return statementStore(getDatabase()).listStatementReport(userId, companyId, from, to);
}
