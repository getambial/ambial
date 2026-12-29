import "server-only";

import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import type { Pool } from "pg";
import { allowedOrigins } from "./auth-origins";
import { getDatabase } from "./database";
import { DEMO_EMAIL, isDemoEnabled } from "./demo/seed";

let auth: ReturnType<typeof createAuth> | undefined;

const FIRST_USER_SIGNUP_LOCK_KEY = 617_482_901;

export function isPublicSignUpAllowed(): boolean {
  return process.env.AMBIAL_ALLOW_SIGNUP === "true";
}

export async function hasAnyUser(database: Pool = getDatabase()): Promise<boolean> {
  const result = await database.query('SELECT 1 FROM "user" LIMIT 1');
  return (result.rowCount ?? 0) > 0;
}

/**
 * Self-hoster-friendly default: when AMBIAL_ALLOW_SIGNUP is unset/false, registration
 * stays open until the first owner account is created, then closes automatically.
 */
export async function isSignUpOpen(database: Pool = getDatabase()): Promise<boolean> {
  if (isPublicSignUpAllowed()) return true;
  return !(await hasAnyUser(database));
}

/**
 * Serialises public sign-up requests across connections/replicas when AMBIAL_ALLOW_SIGNUP
 * is false so two concurrent requests on a fresh install cannot both register.
 */
export async function withSignUpGate<T, C = T>(
  database: Pool,
  run: () => Promise<T>,
  onClosed: () => C,
): Promise<T | C> {
  if (isPublicSignUpAllowed()) return run();
  const client = await database.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [FIRST_USER_SIGNUP_LOCK_KEY]);
    const existing = await client.query('SELECT 1 FROM "user" LIMIT 1');
    if ((existing.rowCount ?? 0) > 0) return onClosed();
    return await run();
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1)", [FIRST_USER_SIGNUP_LOCK_KEY])
      .catch(() => {});
    client.release();
  }
}

export function createAuth(database: Pool = getDatabase()) {
  const secret = process.env.AMBIAL_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("AMBIAL_SECRET must contain at least 32 characters.");
  }
  const baseURL = process.env.AMBIAL_URL;
  if (!baseURL) throw new Error("AMBIAL_URL is required.");
  return betterAuth({
    appName: "Ambial",
    basePath: "/app/api/auth",
    baseURL,
    trustedOrigins: allowedOrigins(
      baseURL,
      process.env.NODE_ENV,
      process.env.AMBIAL_TRUSTED_ORIGINS,
    ),
    secret,
    database,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (isPublicSignUpAllowed()) return;
            if (isDemoEnabled() && user.email === DEMO_EMAIL) return;
            if (await hasAnyUser(database)) {
              throw new APIError("FORBIDDEN", {
                code: "SIGNUP_DISABLED",
                message: "New account registration is closed.",
              });
            }
          },
        },
      },
    },
    rateLimit: { enabled: true, storage: "database" },
  });
}

export function getAuth() {
  auth ??= createAuth();
  return auth;
}
