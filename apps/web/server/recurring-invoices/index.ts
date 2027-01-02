import "server-only";

import type { RecurringScheduleInput } from "@/lib/recurring-invoices";
import { getDatabase } from "@/server/database";
import { recurringInvoiceStore } from "./store";

export {
  RecurringInvoiceError,
  type RunDueSchedulesSummary,
  type RunScheduleResult,
} from "./store";

export function listRecurringSchedules(userId: string, companyId: string) {
  return recurringInvoiceStore(getDatabase()).listSchedules(userId, companyId);
}

export function listRecurringRuns(userId: string, companyId: string, scheduleId: string) {
  return recurringInvoiceStore(getDatabase()).listRuns(userId, companyId, scheduleId);
}

export function createRecurringSchedule(
  userId: string,
  companyId: string,
  input: RecurringScheduleInput,
) {
  return recurringInvoiceStore(getDatabase()).createSchedule(userId, companyId, input);
}

export function updateRecurringSchedule(
  userId: string,
  companyId: string,
  scheduleId: string,
  input: RecurringScheduleInput,
) {
  return recurringInvoiceStore(getDatabase()).updateSchedule(userId, companyId, scheduleId, input);
}

export function setRecurringScheduleStatus(
  userId: string,
  companyId: string,
  scheduleId: string,
  status: "active" | "paused",
) {
  return recurringInvoiceStore(getDatabase()).setScheduleStatus(
    userId,
    companyId,
    scheduleId,
    status,
  );
}

export function deleteRecurringSchedule(userId: string, companyId: string, scheduleId: string) {
  return recurringInvoiceStore(getDatabase()).deleteSchedule(userId, companyId, scheduleId);
}

export function runRecurringSchedule(userId: string, companyId: string, scheduleId: string) {
  return recurringInvoiceStore(getDatabase()).runSchedule(userId, companyId, scheduleId);
}

export function runDueRecurringSchedules(userId: string, companyId: string) {
  return recurringInvoiceStore(getDatabase()).runDueForCompany(userId, companyId);
}

export function runAllDueRecurringSchedulesForCron() {
  return recurringInvoiceStore(getDatabase()).runAllDueForCron();
}
