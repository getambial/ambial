import "server-only";

import type { ConnectTokenFeedInput } from "../../lib/bank-sync";
import { getDatabase } from "../database";
import { listConnectorDescriptors } from "./registry";
import { bankSyncStore } from "./store";

export { BankSyncCryptoError } from "./crypto";
export { listConnectorDescriptors } from "./registry";
export { bankSyncStore } from "./store";
export { BankSyncError } from "./types";

export function listBankConnections(userId: string, companyId: string) {
  return bankSyncStore(getDatabase()).listConnections(userId, companyId);
}

export function isSharedDemoWorkspace(userId: string, companyId: string) {
  return bankSyncStore(getDatabase()).isSharedDemoWorkspace(userId, companyId);
}

export function connectBankTokenFeed(
  userId: string,
  companyId: string,
  input: ConnectTokenFeedInput,
) {
  return bankSyncStore(getDatabase()).connectTokenFeed(userId, companyId, input);
}

export function reconnectBankTokenFeed(
  userId: string,
  companyId: string,
  connectionId: string,
  token: string,
) {
  return bankSyncStore(getDatabase()).reconnectTokenFeed(userId, companyId, connectionId, token);
}

export function syncBankConnection(userId: string, companyId: string, connectionId: string) {
  return bankSyncStore(getDatabase()).syncConnection(userId, companyId, connectionId);
}

export function toggleBankAccountSync(
  userId: string,
  companyId: string,
  connectionId: string,
  accountId: string,
  enabled: boolean,
) {
  return bankSyncStore(getDatabase()).toggleAccountSync(
    userId,
    companyId,
    connectionId,
    accountId,
    enabled,
  );
}

export function disconnectBankConnection(userId: string, companyId: string, connectionId: string) {
  return bankSyncStore(getDatabase()).disconnectConnection(userId, companyId, connectionId);
}

export function listAvailableConnectors() {
  return listConnectorDescriptors();
}
