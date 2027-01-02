import "server-only";

import { headers } from "next/headers";
import { cache } from "react";
import { getAuth } from "./auth";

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
