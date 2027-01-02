import "server-only";

import { headers } from "next/headers";
import type { Pool } from "pg";
import { cache } from "react";
import { getAuth } from "./auth";
import { getDatabase } from "./database";

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
};

export type ActiveSession = {
  user: SessionUser;
  sessionToken: string;
};

export type UserSessionSummary = {
  id: string;
  isCurrent: boolean;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: Date;
  expiresAt: Date;
};

// Deduplicate session lookups within a single React Server Component request (layout + page).
export const getCurrentSession = cache(async (): Promise<ActiveSession | null> => {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({ headers: requestHeaders });
  if (!session) return null;
  return {
    user: {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      emailVerified: Boolean(session.user.emailVerified),
    },
    sessionToken: session.session.token,
  };
});

export const getUser = cache(async (): Promise<SessionUser | null> => {
  const session = await getCurrentSession();
  return session?.user ?? null;
});

/**
 * Lists non-expired sessions for the authenticated user without requiring Better Auth's
 * 24-hour fresh-session check and without exposing raw bearer tokens outside the server.
 */
export async function listActiveUserSessions(
  userId: string,
  currentSessionToken: string,
  database: Pool = getDatabase(),
): Promise<UserSessionSummary[]> {
  const result = await database.query<{
    id: string;
    token: string;
    userAgent: string | null;
    ipAddress: string | null;
    createdAt: Date | string;
    expiresAt: Date | string;
  }>(
    `SELECT "id", "token", "userAgent", "ipAddress", "createdAt", "expiresAt"
     FROM "session"
     WHERE "userId" = $1 AND "expiresAt" > NOW()
     ORDER BY "createdAt" DESC`,
    [userId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    isCurrent: row.token === currentSessionToken,
    userAgent: row.userAgent,
    ipAddress: row.ipAddress,
    createdAt: new Date(row.createdAt),
    expiresAt: new Date(row.expiresAt),
  }));
}

/**
 * Looks up the bearer token of a session owned by `userId` for server-side revocation.
 */
export async function findUserSessionTokenById(
  userId: string,
  sessionId: string,
  database: Pool = getDatabase(),
): Promise<string | null> {
  const result = await database.query<{ token: string }>(
    `SELECT "token"
     FROM "session"
     WHERE "id" = $1 AND "userId" = $2 AND "expiresAt" > NOW()
     LIMIT 1`,
    [sessionId, userId],
  );
  return result.rows[0]?.token ?? null;
}
