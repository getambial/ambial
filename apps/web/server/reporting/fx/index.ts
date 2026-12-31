import "server-only";

import type { FxRateInput } from "@ambial/core/fx";
import type { Pool } from "pg";
import { ecbRateStore } from "./store";

export function loadEcbRates(database: Pool, from: string, to: string): Promise<FxRateInput[]> {
  return ecbRateStore(database).loadEcbRates(from, to);
}

export function loadCachedFxObservations(
  database: Pool,
  from: string,
  to: string,
): Promise<FxRateInput[]> {
  return ecbRateStore(database).loadCachedFxObservations(from, to);
}
