import "server-only";

import {
  type BankConnectorDescriptor,
  type BankConnectorId,
  isValidConnectorSlug,
} from "../../lib/bank-sync";
import { enableBankingConnector } from "./providers/enable-banking";
import { starlingConnector } from "./providers/starling";
import { stripeConnector } from "./providers/stripe";
import { type BankConnector, type BankConnectorRegistryMap, BankSyncError } from "./types";

export const defaultBankConnectorRegistry: BankConnectorRegistryMap = {
  "enable-banking": enableBankingConnector,
  starling: starlingConnector,
  stripe: stripeConnector,
};

const defaultRegistry = defaultBankConnectorRegistry;

function isDirectBankTokenDisabled(connector: BankConnector): boolean {
  return (
    process.env.AMBIAL_DISABLE_DIRECT_BANK_TOKENS === "true" &&
    connector.authKind === "token" &&
    connector.dataKind === "bank-transactions"
  );
}

function isConnectorAvailable(connector: BankConnector): boolean {
  if (isDirectBankTokenDisabled(connector)) return false;
  if (connector.isConfigured && !connector.isConfigured()) return false;
  return connector.descriptor.available;
}

const RESERVED_IMPORTER_PROVIDERS = new Set(["csv", "revolut"]);

function assertCanonicalConnectorIdentity(key: string, connector: BankConnector): void {
  if (!isValidConnectorSlug(key)) {
    throw new BankSyncError("conflict", `Connector key "${key}" is not a valid provider slug.`);
  }
  if (RESERVED_IMPORTER_PROVIDERS.has(key)) {
    throw new BankSyncError(
      "conflict",
      `Connector key "${key}" is reserved for built-in statement importers.`,
    );
  }
  if (connector.descriptor.id !== key) {
    throw new BankSyncError(
      "conflict",
      `Connector "${key}" descriptor ID "${connector.descriptor.id}" does not match its registry key.`,
    );
  }
  if (connector.dataKind === "bank-transactions" && connector.statementProvider !== key) {
    throw new BankSyncError(
      "conflict",
      `Connector "${key}" statementProvider "${connector.statementProvider}" must match its canonical connector ID.`,
    );
  }
}

export function listConnectorDescriptors(
  registry: BankConnectorRegistryMap = defaultRegistry,
): BankConnectorDescriptor[] {
  const descriptors: BankConnectorDescriptor[] = [];
  for (const [key, connector] of Object.entries(registry)) {
    if (!connector) continue;
    assertCanonicalConnectorIdentity(key, connector);
    descriptors.push({
      ...connector.descriptor,
      available: isConnectorAvailable(connector),
    });
  }
  return descriptors;
}

/**
 * Returns every registered bank-transaction connector's `statementProvider` regardless of whether
 * its live credentials/env vars are currently configured, so historical synced balances and
 * transactions remain classified consistently even if a connector is later disabled.
 */
export function syncedBankProvidersFromRegistry(
  registry: BankConnectorRegistryMap = defaultRegistry,
): string[] {
  const providers: string[] = [];
  for (const [key, connector] of Object.entries(registry)) {
    if (!connector) continue;
    assertCanonicalConnectorIdentity(key, connector);
    if (connector.dataKind === "bank-transactions") {
      if (!providers.includes(connector.statementProvider)) {
        providers.push(connector.statementProvider);
      }
    }
  }
  return providers;
}

export function getBankConnector(
  id: BankConnectorId,
  registry: BankConnectorRegistryMap = defaultRegistry,
): BankConnector {
  if (!isValidConnectorSlug(id)) {
    throw new BankSyncError("validation", "Choose a supported bank or payment connector.");
  }
  const connector = Object.hasOwn(registry, id) ? registry[id] : undefined;
  if (!connector) {
    throw new BankSyncError("validation", `Connector "${id}" is not enabled yet.`);
  }
  assertCanonicalConnectorIdentity(id, connector);
  if (isDirectBankTokenDisabled(connector)) {
    throw new BankSyncError(
      "validation",
      `${connector.descriptor.name} direct personal tokens are disabled on this deployment.`,
    );
  }
  if (connector.isConfigured && !connector.isConfigured()) {
    throw new BankSyncError(
      "validation",
      `${connector.descriptor.name} is not configured on this server yet.`,
      undefined,
      "config_error",
    );
  }
  return connector;
}
