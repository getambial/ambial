import { redirect } from "next/navigation";
import { connection } from "next/server";

import { AuthForm } from "@/features/auth/auth-form";
import { AuthFrame } from "@/features/auth/auth-frame";
import { isSignUpOpen } from "@/server/auth";
import { isDemoEnabled } from "@/server/demo";
import { getUser } from "@/server/session";

export default async function LoginPage() {
  await connection();
  if (await getUser()) redirect("/app");
  const signUpOpen = await isSignUpOpen();
  return (
    <AuthFrame>
      <AuthForm mode="login" demoEnabled={isDemoEnabled()} signUpOpen={signUpOpen} />
    </AuthFrame>
  );
}
