import { redirect } from "next/navigation";
import { connection } from "next/server";

import { AuthForm } from "@/features/auth/auth-form";
import { AuthFrame } from "@/features/auth/auth-frame";
import { isSignUpOpen } from "@/server/auth";
import { getUser } from "@/server/session";

export default async function SignupPage() {
  await connection();
  if (await getUser()) redirect("/app");
  if (!(await isSignUpOpen())) redirect("/app/login");
  return (
    <AuthFrame>
      <AuthForm mode="signup" />
    </AuthFrame>
  );
}
