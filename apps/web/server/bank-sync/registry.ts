import "server-only";

import type { BankConnectorDescriptor, BankConnectorId } from "../../lib/bank-sync";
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

export function listConnectorDescriptors(
  registry: BankConnectorRegistryMap = defaultRegistry,
): BankConnectorDescriptor[] {
  return Object.values(registry)
    .filter((connector): connector is BankConnector => Boolean(connector))
    .map((connector) => ({
      ...connector.descriptor,
      available: isConnectorAvailable(connector),
    }));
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
  for (const connector of Object.values(registry)) {
    if (connector && connector.dataKind === "bank-transactions") {
      if (!providers.includes(connector.statementProvider)) {
        providers.push(connector.statementProvider);
      }
    }
  }
  return providers;
}

export function getBankConnector(
  id: BankConnectorId | (string & {}),
  registry: BankConnectorRegistryMap = defaultRegistry,
): BankConnector {
  const connector = registry[id];
  if (!connector) {
    throw new BankSyncError("validation", `Connector "${id}" is not enabled yet.`);
  }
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
