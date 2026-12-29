"use client";

import { t, type MessageKey } from "@/i18n";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { authClient } from "@/lib/auth-client";

const authErrors = new Map<string, MessageKey>([
  ["INVALID_EMAIL", "auth.invalidEmail"],
  ["INVALID_EMAIL_OR_PASSWORD", "auth.invalidCredentials"],
  ["PASSWORD_TOO_SHORT", "auth.passwordTooShort"],
  ["PASSWORD_TOO_LONG", "auth.passwordTooLong"],
  ["USER_ALREADY_EXISTS", "auth.existingUser"],
  ["USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", "auth.existingEmail"],
  ["SIGNUP_DISABLED", "auth.signupDisabled"],
]);

export function AuthForm({
  mode,
  demoEnabled = false,
  signUpOpen = true,
}: {
  mode: "login" | "signup";
  demoEnabled?: boolean;
  signUpOpen?: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const signup = mode === "signup";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    setPending(true);
    setError("");
    try {
      const result = signup
        ? await authClient.signUp.email({
            email,
            password,
            name: String(form.get("name") ?? "").trim(),
          })
        : await authClient.signIn.email({ email, password });
      if (result.error) {
        const key =
          authErrors.get(result.error.code ?? "") ??
          (signup ? "auth.signupFailed" : "auth.signInFailed");
        setError(t(key));
        setPending(false);
        return;
      }
      router.replace("/app");
      router.refresh();
    } catch {
      setError(t("auth.connectionFailed"));
      setPending(false);
    }
  }

  return (
    <div className="grid gap-6">
      <div>
        <h1>{signup ? t("auth.createYourAccount") : t("auth.welcomeBack")}</h1>
        <p className="mt-2 text-muted-foreground">
          {signup ? t("auth.signupDescription") : t("auth.loginDescription")}
        </p>
      </div>
      <form onSubmit={submit} className="grid gap-4">
        {signup ? (
          <TextField
            id="name"
            name="name"
            label={t("auth.yourName")}
            autoComplete="name"
            required
            maxLength={100}
            disabled={pending}
          />
        ) : null}
        <TextField
          id="email"
          name="email"
          label={t("auth.email")}
          type="email"
          autoComplete="email"
          required
          maxLength={254}
          disabled={pending}
        />
        <TextField
          id="password"
          name="password"
          label={t("auth.password")}
          type="password"
          autoComplete={signup ? "new-password" : "current-password"}
          required
          minLength={signup ? 12 : undefined}
          maxLength={128}
          hint={signup ? t("auth.passwordHint") : undefined}
          disabled={pending}
        />
        {error ? <Feedback tone="danger" title={error} /> : null}
        <Button type="submit" variant="primary" loading={pending} className="mt-2 w-full">
          {signup ? t("auth.createAccount") : t("auth.signIn")}
        </Button>
      </form>
      {!signup && demoEnabled ? (
        <form action="/app/api/demo" method="post">
          <Button type="submit" variant="secondary" className="w-full" disabled={pending}>
            {t("auth.tryLiveDemo")}
          </Button>
        </form>
      ) : null}
      {signup || signUpOpen ? (
        <p className="text-center text-muted-foreground">
          {signup ? t("auth.alreadyHaveAnAccount") : t("auth.newToAmbial")}
          <Link
            className="font-medium text-foreground underline underline-offset-4"
            href={signup ? "/app/login" : "/app/signup"}
          >
            {signup ? t("auth.signIn") : t("auth.createAnAccount")}
          </Link>
        </p>
      ) : null}
    </div>
  );
}
