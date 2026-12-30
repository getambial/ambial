import "server-only";

import type { ReportingRate } from "@ambial/core/reporting";
import type { Pool } from "pg";
import type { AppCurrency } from "../../../lib/currencies";
import { ecbRateStore } from "./store";

export function loadEcbRates(
  database: Pool,
  from: string,
  to: string,
  targetCurrency: AppCurrency = "GBP",
): Promise<ReportingRate[]> {
  return ecbRateStore(database).loadEcbRates(from, to, targetCurrency);
}
