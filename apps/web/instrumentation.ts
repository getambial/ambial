export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startBankSyncScheduler } = await import("./server/bank-sync/scheduler");
  startBankSyncScheduler();
}
