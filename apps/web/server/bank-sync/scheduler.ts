import "server-only";

import { getDatabase } from "../database";
import { bankSyncStore } from "./store";

const DEFAULT_POLL_SECONDS = 300;
const MIN_POLL_SECONDS = 30;
const MAX_POLL_SECONDS = 3600;

declare global {
  // eslint-disable-next-line no-var
  var __ambialBankSyncSchedulerTimer: ReturnType<typeof setInterval> | undefined;
}

function pollIntervalMs(): number {
  const raw = Number(process.env.AMBIAL_BANK_SYNC_POLL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_POLL_SECONDS * 1000;
  return Math.max(MIN_POLL_SECONDS, Math.min(MAX_POLL_SECONDS, Math.trunc(raw))) * 1000;
}

/**
 * Starts the built-in background bank sync scheduler inside the Node.js server process.
 * Multi-replica safe via per-connection `FOR UPDATE SKIP LOCKED` claims with lease ownership
 * tokens inside `syncDueConnections`.
 */
export function startBankSyncScheduler(): void {
  if (globalThis.__ambialBankSyncSchedulerTimer) return;
  if (process.env.NODE_ENV === "test") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  if (process.env.AMBIAL_DISABLE_BANK_SYNC_SCHEDULER === "true") return;
  if (!process.env.DATABASE_URL?.trim()) return;
  const secret =
    process.env.AMBIAL_BANK_SYNC_KEY?.trim() || process.env.AMBIAL_SECRET?.trim() || "";
  if (secret.length < 16) return;

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await bankSyncStore(getDatabase()).syncDueConnections();
    } catch (error) {
      console.error(
        "[bank-sync] Scheduled sync pass failed:",
        error instanceof Error ? error.name : "UnknownError",
      );
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, pollIntervalMs());
  timer.unref();
  globalThis.__ambialBankSyncSchedulerTimer = timer;
}
