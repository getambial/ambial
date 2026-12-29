import "server-only";

import { headers } from "next/headers";
import { cache } from "react";
import { getAuth } from "./auth";

// Deduplicate session lookups within a single React Server Component request (layout + page).
export const getUser = cache(async (): Promise<{ id: string; email: string } | null> => {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({ headers: requestHeaders });
  return session ? { id: session.user.id, email: session.user.email } : null;
});
