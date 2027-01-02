"use client";

import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({ basePath: "/app/api/auth" });

/**
 * Better Auth's rate limiter returns HTTP 429 with `{ message }` and no `code` field,
 * so client forms must check both HTTP status and error code.
 */
export function isRateLimitedError(
  error?: { status?: number; code?: string | null } | null,
): boolean {
  return error?.status === 429 || error?.code === "TOO_MANY_REQUESTS";
}
