import { redirect } from "next/navigation";
import { connection } from "next/server";

import { AuthForm } from "@/features/auth/auth-form";
import { AuthFrame } from "@/features/auth/auth-frame";
import { getAuthEmailCapabilities, isSignUpOpen } from "@/server/auth";
import { getUser } from "@/server/session";

export default async function SignupPage() {
  await connection();
  if (await getUser()) redirect("/app");
  if (!(await isSignUpOpen())) redirect("/app/login");
  const { emailConfigured, requireEmailVerification } = getAuthEmailCapabilities();
  return (
    <AuthFrame>
      <AuthForm
        mode="signup"
        emailConfigured={emailConfigured}
        requireEmailVerification={requireEmailVerification}
      />
    </AuthFrame>
  );
}
