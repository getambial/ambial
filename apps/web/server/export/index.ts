import "server-only";

import type { ReportPeriod } from "../../lib/reports";
import { getDatabase } from "../database";
import { getReceiptBlobStore } from "../receipts/blob-store";
import { loadEcbRates } from "../reporting/fx";
import { accountantPackStore } from "./accountant-pack";

export { AccountantPackError } from "./accountant-pack";

export function exportAccountantPack(userId: string, companyId: string, period: ReportPeriod) {
  return accountantPackStore(
    getDatabase(),
    loadEcbRates,
    getReceiptBlobStore(),
  ).exportAccountantPack(userId, companyId, period);
}
