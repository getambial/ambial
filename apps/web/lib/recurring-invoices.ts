import type { InvoiceTerms } from "@ambial/core/invoices";

export type RecurringCadence = "monthly" | "quarterly" | "yearly";
export type RecurringActionMode = "draft" | "issue" | "issue_and_email";
export type RecurringScheduleStatus = "active" | "paused" | "completed";
export type RecurringRunStatus = "created_draft" | "issued" | "emailed" | "failed";

export const RECURRING_CADENCES: readonly RecurringCadence[] = ["monthly", "quarterly", "yearly"];
export const RECURRING_ACTION_MODES: readonly RecurringActionMode[] = [
  "draft",
  "issue",
  "issue_and_email",
];
export const MAX_RECURRING_NAME_LENGTH = 120;
export const MAX_RECURRING_EMAIL_NOTE_LENGTH = 2000;

export type RecurringInvoiceSchedule = {
  id: string;
  companyId: string;
  name: string;
  status: RecurringScheduleStatus;
  cadence: RecurringCadence;
  actionMode: RecurringActionMode;
  anchorDate: string;
  endDate: string | null;
  nextOccurrenceIndex: number;
  nextRunDate: string | null;
  paymentTermsDays: number;
  recipientEmail: string | null;
  emailNote: string | null;
  templateTerms: InvoiceTerms;
  lastRunAt: string | null;
  lastError: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type RecurringInvoiceRun = {
  id: string;
  scheduleId: string;
  occurrenceIndex: number;
  scheduledDate: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  status: RecurringRunStatus;
  errorMessage: string | null;
  triggeredByName: string;
  ranAt: string;
};

export type RecurringScheduleInput = {
  name: string;
  cadence: RecurringCadence;
  actionMode: RecurringActionMode;
  anchorDate: string;
  endDate?: string | null;
  paymentTermsDays: number;
  recipientEmail?: string | null;
  emailNote?: string | null;
  templateTerms: InvoiceTerms;
};

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

/**
 * Computes the YYYY-MM-DD date for occurrence `occurrenceIndex` (0-based) from `anchorDate`.
 * Anchoring to the start date prevents month-end drift (e.g. Jan 31 -> Feb 28 -> Mar 31 -> Apr 30).
 */
export function computeOccurrenceDate(
  anchorDate: string,
  cadence: RecurringCadence,
  occurrenceIndex: number,
): string {
  if (!isValidIsoDate(anchorDate)) {
    throw new Error(`Invalid anchor date: ${anchorDate}`);
  }
  if (!Number.isInteger(occurrenceIndex) || occurrenceIndex < 0 || occurrenceIndex > 10_000) {
    throw new Error(`Invalid occurrence index: ${occurrenceIndex}`);
  }
  const [yearStr, monthStr, dayStr] = anchorDate.split("-");
  const anchorYear = Number(yearStr);
  const anchorMonth = Number(monthStr);
  const anchorDay = Number(dayStr);

  const monthsPerStep = cadence === "monthly" ? 1 : cadence === "quarterly" ? 3 : 12;
  const totalMonths = anchorYear * 12 + (anchorMonth - 1) + occurrenceIndex * monthsPerStep;
  const targetYear = Math.floor(totalMonths / 12);
  if (targetYear < 1900 || targetYear > 9999) {
    throw new Error(`Computed date year out of range: ${targetYear}`);
  }
  const targetMonth = (totalMonths % 12) + 1;
  const targetDay = Math.min(anchorDay, daysInMonth(targetYear, targetMonth));
  return formatIsoDate(targetYear, targetMonth, targetDay);
}

export function addCalendarDays(isoDate: string, days: number): string {
  if (!isValidIsoDate(isoDate)) {
    throw new Error(`Invalid date: ${isoDate}`);
  }
  if (!Number.isInteger(days) || days < 0 || days > 3650) {
    throw new Error(`Invalid day offset: ${days}`);
  }
  const [yearStr, monthStr, dayStr] = isoDate.split("-");
  const utc = new Date(Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr) + days));
  const resultYear = utc.getUTCFullYear();
  if (resultYear < 1900 || resultYear > 9999) {
    throw new Error(`Computed date year out of range: ${resultYear}`);
  }
  return formatIsoDate(resultYear, utc.getUTCMonth() + 1, utc.getUTCDate());
}

export function computeNextRun(
  anchorDate: string,
  cadence: RecurringCadence,
  endDate: string | null,
  nextOccurrenceIndex: number,
): { completed: boolean; nextRunDate: string | null } {
  const candidate = computeOccurrenceDate(anchorDate, cadence, nextOccurrenceIndex);
  if (endDate && candidate > endDate) {
    return { completed: true, nextRunDate: null };
  }
  return { completed: false, nextRunDate: candidate };
}

export function isScheduleDue(
  schedule: Pick<RecurringInvoiceSchedule, "status" | "nextRunDate">,
  asOfDate: string,
): boolean {
  return (
    schedule.status === "active" &&
    schedule.nextRunDate !== null &&
    schedule.nextRunDate <= asOfDate
  );
}
