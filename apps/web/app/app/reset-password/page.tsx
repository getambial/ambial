import { connection } from "next/server";

import { AuthFrame } from "@/features/auth/auth-frame";
import { ResetPasswordForm } from "@/features/auth/reset-password-form";

function firstParam(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0]?.trim() || null;
  return value?.trim() || null;
}

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[]; error?: string | string[] }>;
}) {
  await connection();
  const params = await searchParams;
  const token = firstParam(params.token);
  const linkError = firstParam(params.error);
  return (
    <AuthFrame>
      <ResetPasswordForm token={token} linkError={linkError} />
    </AuthFrame>
  );
}
