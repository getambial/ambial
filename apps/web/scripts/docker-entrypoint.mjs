import { Pool } from "pg";
import { migrate } from "./migrate.mjs";

const transientCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "57P03",
  "08001",
  "08006",
]);

function isTransientConnectionError(error) {
  if (!error || typeof error !== "object") return false;
  if (typeof error.code === "string" && transientCodes.has(error.code)) return true;
  if (error instanceof AggregateError) return error.errors.some(isTransientConnectionError);
  return false;
}

async function runMigrations() {
  if (process.env.AMBIAL_AUTO_MIGRATE === "false") return;
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required to run Ambial.");
  }
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    let lastError;
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      try {
        await migrate(database);
        console.log("Ambial database migrations are up to date.");
        return;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (!isTransientConnectionError(error) || attempt === 10) {
          console.error(`Database migration failed: ${message}`);
          throw error;
        }
        console.warn(`Database not ready (${attempt}/10: ${message}), retrying in 2s...`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    throw lastError;
  } finally {
    await database.end();
  }
}

await runMigrations();
await import("../server.js");
