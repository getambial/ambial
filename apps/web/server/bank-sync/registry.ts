import "server-only";

import type { BankConnectorDescriptor, BankConnectorId } from "../../lib/bank-sync";
import { starlingConnector } from "./providers/starling";
import { stripeConnector } from "./providers/stripe";
import { type BankConnector, type BankConnectorRegistryMap, BankSyncError } from "./types";

const defaultRegistry: BankConnectorRegistryMap = {
  starling: starlingConnector,
  stripe: stripeConnector,
};

const plannedDescriptors: readonly BankConnectorDescriptor[] = [
  {
    id: "enable-banking",
    name: "Enable Banking (EU/EEA Open Banking)",
    authKind: "oauth",
    dataKind: "bank-transactions",
    available: false,
    setupHint: "Connect European and UK Open Banking accounts via Enable Banking OAuth.",
    docsUrl: "https://enablebanking.com/docs/api/reference/",
  },
];

export function listConnectorDescriptors(
  registry: BankConnectorRegistryMap = defaultRegistry,
): BankConnectorDescriptor[] {
  const registered = Object.values(registry)
    .filter((connector): connector is BankConnector => Boolean(connector))
    .map((connector) => connector.descriptor);
  const registeredIds = new Set(registered.map((d) => d.id));
  return [...registered, ...plannedDescriptors.filter((d) => !registeredIds.has(d.id))];
}

export function getBankConnector(
  id: BankConnectorId,
  registry: BankConnectorRegistryMap = defaultRegistry,
): BankConnector {
  const connector = registry[id];
  if (!connector) {
    throw new BankSyncError("validation", `Connector "${id}" is not enabled yet.`);
  }
  return connector;
}
