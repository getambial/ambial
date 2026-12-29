import "server-only";

import type { ReportPeriod } from "../lib/reports";
import { getDatabase } from "./database";
import { reportingStore } from "./reporting/store";

export function loadReportOverview(userId: string, companyId: string, period: ReportPeriod) {
  return reportingStore(getDatabase()).loadReportOverview(userId, companyId, period);
}

export function loadProfitAndLoss(userId: string, companyId: string, period: ReportPeriod) {
  return reportingStore(getDatabase()).loadProfitAndLoss(userId, companyId, period);
}
