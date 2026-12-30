export const MAX_LOCK_REASON_LENGTH = 500;

export type PeriodLockEvent = {
  id: string;
  previousLockDate: string | null;
  newLockDate: string | null;
  reason: string | null;
  changedByName: string;
  changedAt: string;
};

export type PeriodLockSummary = {
  lockDate: string | null;
  history: PeriodLockEvent[];
};

export type PeriodLockReadiness = {
  throughDate: string;
  pendingBankTransactions: number;
  draftInvoices: number;
  unratedVatItems: number;
  totalWarnings: number;
};

export type UpdateLockDateInput = {
  lockDate: string | null;
  reason?: string;
};

export function isDateLocked(date: string, lockDate: string | null | undefined): boolean {
  return Boolean(lockDate && date <= lockDate);
}

export function isReopeningLock(
  previousLockDate: string | null | undefined,
  nextLockDate: string | null,
): boolean {
  if (!previousLockDate) return false;
  return nextLockDate === null || nextLockDate < previousLockDate;
}
