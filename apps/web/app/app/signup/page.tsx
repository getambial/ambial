import { redirect } from "next/navigation";

import { AuthForm } from "@/features/auth/auth-form";
import { AuthFrame } from "@/features/auth/auth-frame";
import { isSignUpDisabled } from "@/server/auth";
import { getUser } from "@/server/session";

export default async function SignupPage() {
  if (await getUser()) redirect("/app");
  if (isSignUpDisabled()) redirect("/app/login");
  return (
    <AuthFrame>
      <AuthForm mode="signup" />
    </AuthFrame>
  );
}
