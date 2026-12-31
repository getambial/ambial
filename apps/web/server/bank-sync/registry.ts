import "server-only";

import type { BankConnectorDescriptor, BankConnectorId } from "../../lib/bank-sync";
import { enableBankingConnector } from "./providers/enable-banking";
import { starlingConnector } from "./providers/starling";
import { stripeConnector } from "./providers/stripe";
import { type BankConnector, type BankConnectorRegistryMap, BankSyncError } from "./types";

const defaultRegistry: BankConnectorRegistryMap = {
  "enable-banking": enableBankingConnector,
  starling: starlingConnector,
  stripe: stripeConnector,
};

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

export function getBankConnector(
  id: BankConnectorId,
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
