import { redirect } from "next/navigation";
import { connection } from "next/server";

import { AuthForm } from "@/features/auth/auth-form";
import { AuthFrame } from "@/features/auth/auth-frame";
import { getAuthEmailCapabilities, isSignUpOpen } from "@/server/auth";
import { getUser } from "@/server/session";

export default async function LoginPage() {
  await connection();
  if (await getUser()) redirect("/app");
  const signUpOpen = await isSignUpOpen();
  const { emailConfigured } = getAuthEmailCapabilities();
  return (
    <AuthFrame>
      <AuthForm mode="login" signUpOpen={signUpOpen} emailConfigured={emailConfigured} />
    </AuthFrame>
  );
}
