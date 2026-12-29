import "server-only";

import { Pool } from "pg";

const globalForDatabase = globalThis as typeof globalThis & { __ambialPool?: Pool };

export function getDatabase(): Pool {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required to use Ambial.");
  // Cache on globalThis so Next.js dev HMR reloads reuse one connection pool instead of leaking pools.
  globalForDatabase.__ambialPool ??= new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
  });
  return globalForDatabase.__ambialPool;
}
