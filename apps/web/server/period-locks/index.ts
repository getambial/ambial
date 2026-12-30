import "server-only";

import type { UpdateLockDateInput } from "../../lib/period-locks";
import { getDatabase } from "../database";
import { periodLockStore } from "./store";

export {
  assertDatesAfterLock,
  assertPeriodOpen,
  PeriodLockError,
  periodLockStore,
  readCompanyLockDate,
} from "./store";

export async function loadPeriodLock(userId: string, companyId: string) {
  return periodLockStore(getDatabase()).loadPeriodLock(userId, companyId);
}

export async function loadPeriodLockReadiness(
  userId: string,
  companyId: string,
  throughDate: string,
) {
  return periodLockStore(getDatabase()).loadReadiness(userId, companyId, throughDate);
}

export async function updatePeriodLockDate(
  userId: string,
  companyId: string,
  input: UpdateLockDateInput,
) {
  return periodLockStore(getDatabase()).updateLockDate(userId, companyId, input);
}
