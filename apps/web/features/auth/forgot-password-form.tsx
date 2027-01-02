"use client";

import { t } from "@/i18n";

import Link from "next/link";
import { type FormEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { authClient, isRateLimitedError } from "@/lib/auth-client";

export function ForgotPasswordForm({ emailConfigured }: { emailConfigured: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [submittedEmail, setSubmittedEmail] = useState("");

  if (!emailConfigured) {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.forgotPasswordTitle")}</h1>
        </div>
        <Feedback tone="warning" title={t("auth.resetUnavailableTitle")}>
          {t("auth.resetUnavailableBody")}
        </Feedback>
        <p className="text-center text-muted-foreground">
          <Link
            className="font-medium text-foreground underline underline-offset-4"
            href="/app/login"
          >
            {t("auth.backToSignIn")}
          </Link>
        </p>
      </div>
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    if (!email) return;
    setPending(true);
    setError("");
    try {
      const result = await authClient.requestPasswordReset({
        email,
        redirectTo: "/app/reset-password",
      });
      if (result.error) {
        if (isRateLimitedError(result.error)) {
          setError(t("auth.tooManyRequests"));
        } else if (result.error.code === "INVALID_EMAIL") {
          setError(t("auth.invalidEmail"));
        } else {
          setError(t("auth.connectionFailed"));
        }
        setPending(false);
        return;
      }
      setSubmittedEmail(email);
      setPending(false);
    } catch {
      setError(t("auth.connectionFailed"));
      setPending(false);
    }
  }

  if (submittedEmail) {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.resetLinkSentTitle")}</h1>
          <p className="mt-2 text-muted-foreground">
            {t("auth.resetLinkSentBody", { email: submittedEmail })}
          </p>
        </div>
        <p className="text-center text-muted-foreground">
          <Link
            className="font-medium text-foreground underline underline-offset-4"
            href="/app/login"
          >
            {t("auth.backToSignIn")}
          </Link>
        </p>
      </div>
    );
  }

  return (
    <div className="grid gap-6">
      <div>
        <h1>{t("auth.forgotPasswordTitle")}</h1>
        <p className="mt-2 text-muted-foreground">{t("auth.forgotPasswordDescription")}</p>
      </div>
      <form onSubmit={submit} className="grid gap-4">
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
        {error ? <Feedback tone="danger" title={error} /> : null}
        <Button type="submit" variant="primary" loading={pending} className="mt-2 w-full">
          {t("auth.sendResetLink")}
        </Button>
      </form>
      <p className="text-center text-muted-foreground">
        <Link
          className="font-medium text-foreground underline underline-offset-4"
          href="/app/login"
        >
          {t("auth.backToSignIn")}
        </Link>
      </p>
    </div>
  );
}
