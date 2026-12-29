import "server-only";

import { getDatabase } from "../database";
import { balanceSheetStore } from "./store";

export function loadBalanceSheet(userId: string, companyId: string, asOf: string) {
  return balanceSheetStore(getDatabase()).loadBalanceSheet(userId, companyId, asOf);
}
