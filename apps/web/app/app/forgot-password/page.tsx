import { redirect } from "next/navigation";
import { connection } from "next/server";

import { AuthFrame } from "@/features/auth/auth-frame";
import { ForgotPasswordForm } from "@/features/auth/forgot-password-form";
import { getAuthEmailCapabilities } from "@/server/auth";
import { getUser } from "@/server/session";

export default async function ForgotPasswordPage() {
  await connection();
  if (await getUser()) redirect("/app");
  const { emailConfigured } = getAuthEmailCapabilities();
  return (
    <AuthFrame>
      <ForgotPasswordForm emailConfigured={emailConfigured} />
    </AuthFrame>
  );
}
