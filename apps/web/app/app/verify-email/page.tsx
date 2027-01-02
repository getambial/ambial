import { connection } from "next/server";

import { AuthFrame } from "@/features/auth/auth-frame";
import { VerifyEmailCard } from "@/features/auth/verify-email-card";
import { getAuthEmailCapabilities } from "@/server/auth";
import { getUser } from "@/server/session";

function firstParam(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0]?.trim() || null;
  return value?.trim() || null;
}

export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ kind?: string | string[]; error?: string | string[] }>;
}) {
  await connection();
  const [params, user] = await Promise.all([searchParams, getUser()]);
  const rawKind = firstParam(params.kind);
  const kind = rawKind === "verification" || rawKind === "email-change" ? rawKind : null;
  const linkError = firstParam(params.error);
  const { emailConfigured } = getAuthEmailCapabilities();
  return (
    <AuthFrame>
      <VerifyEmailCard
        kind={kind}
        linkError={linkError}
        signedIn={user !== null}
        userEmail={user?.email ?? null}
        emailVerified={user?.emailVerified ?? false}
        emailConfigured={emailConfigured}
      />
    </AuthFrame>
  );
}
