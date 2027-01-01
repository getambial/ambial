import "server-only";

import type { SaveOpeningBalanceInput } from "../../lib/opening-balances";
import { getDatabase } from "../database";
import { openingBalanceStore } from "./store";

export { OpeningBalanceError } from "./store";

export function loadOpeningBalances(userId: string, companyId: string) {
  return openingBalanceStore(getDatabase()).loadOpeningBalances(userId, companyId);
}

export function saveOpeningBalance(
  userId: string,
  companyId: string,
  input: SaveOpeningBalanceInput,
) {
  return openingBalanceStore(getDatabase()).saveOpeningBalance(userId, companyId, input);
}

export function deleteOpeningBalance(
  userId: string,
  companyId: string,
  id: string,
  expectedRevision: number,
) {
  return openingBalanceStore(getDatabase()).deleteOpeningBalance(
    userId,
    companyId,
    id,
    expectedRevision,
  );
}
