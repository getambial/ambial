import "server-only";

import type { CreateCompanyPartyInput, UpdateCompanyPartyInput } from "../../lib/parties";
import { getDatabase } from "../database";
import { partyStore } from "./store";

export {
  PartyStoreError,
  partyStore,
  resolveCompanyParty,
  seedInitialCompanyParty,
} from "./store";

export async function listCompanyParties(
  userId: string,
  companyId: string,
  options?: { includeArchived?: boolean },
) {
  return partyStore(getDatabase()).listParties(userId, companyId, options);
}

export async function createCompanyParty(
  userId: string,
  companyId: string,
  input: CreateCompanyPartyInput,
) {
  return partyStore(getDatabase()).createParty(userId, companyId, input);
}

export async function updateCompanyParty(
  userId: string,
  companyId: string,
  partyId: string,
  input: UpdateCompanyPartyInput,
) {
  return partyStore(getDatabase()).updateParty(userId, companyId, partyId, input);
}
