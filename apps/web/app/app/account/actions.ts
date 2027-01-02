"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";

import { getAuth } from "@/server/auth";
import { getCurrentSession } from "@/server/session";

export type SessionActionResult = { ok: true } | { ok: false; error: string };

export async function revokeSessionAction(sessionId: string): Promise<SessionActionResult> {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    return { ok: false, error: "Invalid session." };
  }
  const current = await getCurrentSession();
  if (!current) {
    return { ok: false, error: "You must be signed in." };
  }

  const requestHeaders = await headers();
  try {
    const sessions = await getAuth().api.listSessions({ headers: requestHeaders });
    const target = sessions.find((item) => item.id === sessionId);
    if (!target) {
      return { ok: false, error: "Session not found." };
    }
    if (target.token === current.sessionToken) {
      return { ok: false, error: "Use Sign out to end your current session." };
    }
    await getAuth().api.revokeSession({
      headers: requestHeaders,
      body: { token: target.token },
    });
    revalidatePath("/app/account");
    return { ok: true };
  } catch {
    return { ok: false, error: "Could not sign out that session. Please try again." };
  }
}

export async function revokeOtherSessionsAction(): Promise<SessionActionResult> {
  const current = await getCurrentSession();
  if (!current) {
    return { ok: false, error: "You must be signed in." };
  }

  const requestHeaders = await headers();
  try {
    await getAuth().api.revokeOtherSessions({ headers: requestHeaders });
    revalidatePath("/app/account");
    return { ok: true };
  } catch {
    return { ok: false, error: "Could not sign out other sessions. Please try again." };
  }
}
