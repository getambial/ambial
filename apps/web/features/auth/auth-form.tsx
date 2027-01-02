"use client";

import { type MessageKey, t } from "@/i18n";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { authClient, isRateLimitedError } from "@/lib/auth-client";

const authErrors = new Map<string, MessageKey>([
  ["INVALID_EMAIL", "auth.invalidEmail"],
  ["INVALID_EMAIL_OR_PASSWORD", "auth.invalidCredentials"],
  ["PASSWORD_TOO_SHORT", "auth.passwordTooShort"],
  ["PASSWORD_TOO_LONG", "auth.passwordTooLong"],
  ["USER_ALREADY_EXISTS", "auth.existingUser"],
  ["USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", "auth.existingEmail"],
  ["SIGNUP_DISABLED", "auth.signupDisabled"],
  ["EMAIL_NOT_VERIFIED", "auth.emailNotVerified"],
  ["EMAIL_DELIVERY_FAILED", "auth.emailDeliveryFailed"],
  ["TOO_MANY_REQUESTS", "auth.tooManyRequests"],
]);

export function AuthForm({
  mode,
  signUpOpen = true,
  emailConfigured = false,
  requireEmailVerification = false,
}: {
  mode: "login" | "signup";
  signUpOpen?: boolean;
  emailConfigured?: boolean;
  requireEmailVerification?: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [unverifiedEmail, setUnverifiedEmail] = useState("");
  const [verificationSentTo, setVerificationSentTo] = useState("");
  const [resendPending, setResendPending] = useState(false);
  const [resendNotice, setResendNotice] = useState("");
  const [resendError, setResendError] = useState("");
  const signup = mode === "signup";

  async function resendVerification(targetEmail: string) {
    setResendPending(true);
    setResendNotice("");
    setResendError("");
    try {
      const result = await authClient.sendVerificationEmail({
        email: targetEmail,
        callbackURL: "/app/verify-email?kind=verification",
      });
      if (result.error) {
        if (isRateLimitedError(result.error)) {
          setResendError(t("auth.tooManyRequests"));
        } else {
          const key = authErrors.get(result.error.code ?? "") ?? "auth.verificationResendFailed";
          setResendError(t(key));
        }
      } else {
        setResendNotice(t("auth.verificationResent"));
      }
    } catch {
      setResendError(t("auth.connectionFailed"));
    } finally {
      setResendPending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    setPending(true);
    setError("");
    setUnverifiedEmail("");
    setResendNotice("");
    setResendError("");
    try {
      const result = signup
        ? await authClient.signUp.email({
            email,
            password,
            name: String(form.get("name") ?? "").trim(),
            callbackURL: "/app/verify-email?kind=verification",
          })
        : await authClient.signIn.email({ email, password });
      if (result.error) {
        if (isRateLimitedError(result.error)) {
          setError(t("auth.tooManyRequests"));
          setPending(false);
          return;
        }
        if (!signup && result.error.code === "EMAIL_NOT_VERIFIED") {
          setUnverifiedEmail(email);
        }
        const key =
          authErrors.get(result.error.code ?? "") ??
          (signup ? "auth.signupFailed" : "auth.signInFailed");
        setError(t(key));
        setPending(false);
        return;
      }
      if (signup && requireEmailVerification && !result.data?.token) {
        setVerificationSentTo(email);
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

  if (verificationSentTo) {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.checkYourInboxTitle")}</h1>
          <p className="mt-2 text-muted-foreground">
            {t("auth.checkYourInboxBody", { email: verificationSentTo })}
          </p>
        </div>
        {resendNotice ? <Feedback tone="success" title={resendNotice} /> : null}
        {resendError ? <Feedback tone="danger" title={resendError} /> : null}
        <div className="grid gap-3">
          {emailConfigured ? (
            <Button
              type="button"
              variant="secondary"
              loading={resendPending}
              onClick={() => resendVerification(verificationSentTo)}
              className="w-full"
            >
              {t("auth.resendVerification")}
            </Button>
          ) : null}
          <p className="text-center text-muted-foreground">
            <Link
              className="font-medium text-foreground underline underline-offset-4"
              href="/app/login"
            >
              {t("auth.backToSignIn")}
            </Link>
          </p>
        </div>
      </div>
    );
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
        <div className="grid gap-1.5">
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
          {!signup && emailConfigured ? (
            <div className="flex justify-end">
              <Link
                href="/app/forgot-password"
                className="text-caption text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                {t("auth.forgotPassword")}
              </Link>
            </div>
          ) : null}
        </div>
        {error ? <Feedback tone="danger" title={error} /> : null}
        {unverifiedEmail && emailConfigured ? (
          <div className="grid gap-2">
            {resendNotice ? <Feedback tone="success" title={resendNotice} /> : null}
            {resendError ? <Feedback tone="danger" title={resendError} /> : null}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={resendPending}
              onClick={() => resendVerification(unverifiedEmail)}
              className="w-full"
            >
              {t("auth.resendVerification")}
            </Button>
          </div>
        ) : null}
        <Button type="submit" variant="primary" loading={pending} className="mt-2 w-full">
          {signup ? t("auth.createAccount") : t("auth.signIn")}
        </Button>
      </form>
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
