import "server-only";

import type { ReportPeriod } from "../../lib/reports";
import { getDatabase } from "../database";
import { vatReturnStore } from "./store";

export { vatReturnStore } from "./store";

export function loadUkVatReturn(userId: string, companyId: string, period: ReportPeriod) {
  return vatReturnStore(getDatabase()).loadUkVatReturn(userId, companyId, period);
}
