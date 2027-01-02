"use client";

import { t } from "@/i18n";

import Link from "next/link";
import { type FormEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button-variants";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { authClient, isRateLimitedError } from "@/lib/auth-client";

export function VerifyEmailCard({
  kind,
  linkError,
  signedIn,
  userEmail,
  emailVerified,
  emailConfigured,
}: {
  kind: "verification" | "email-change" | null;
  linkError: string | null;
  signedIn: boolean;
  userEmail: string | null;
  emailVerified: boolean;
  emailConfigured: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function resend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    if (!email) return;
    setPending(true);
    setNotice("");
    setError("");
    try {
      const result = await authClient.sendVerificationEmail({
        email,
        callbackURL: "/app/verify-email?kind=verification",
      });
      if (result.error) {
        if (isRateLimitedError(result.error)) setError(t("auth.tooManyRequests"));
        else if (result.error.code === "EMAIL_DELIVERY_FAILED") {
          setError(t("auth.emailDeliveryFailed"));
        } else setError(t("auth.verificationResendFailed"));
      } else {
        setNotice(t("auth.verificationResent"));
      }
    } catch {
      setError(t("auth.connectionFailed"));
    } finally {
      setPending(false);
    }
  }

  if (linkError) {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.verifyEmailErrorTitle")}</h1>
          <p className="mt-2 text-muted-foreground">{t("auth.verifyEmailErrorBody")}</p>
        </div>
        {kind === "email-change" && signedIn ? (
          <Link
            href="/app/account"
            className={buttonVariants({ variant: "primary", className: "w-full" })}
          >
            {t("auth.goToAccountSettings")}
          </Link>
        ) : emailConfigured && kind !== "email-change" ? (
          <form onSubmit={resend} className="grid gap-4">
            <TextField
              id="email"
              name="email"
              label={t("auth.email")}
              type="email"
              autoComplete="email"
              defaultValue={userEmail ?? ""}
              required
              maxLength={254}
              disabled={pending}
            />
            {notice ? <Feedback tone="success" title={notice} /> : null}
            {error ? <Feedback tone="danger" title={error} /> : null}
            <Button type="submit" variant="primary" loading={pending} className="w-full">
              {t("auth.resendVerification")}
            </Button>
          </form>
        ) : null}
        <p className="text-center text-muted-foreground">
          <Link
            className="font-medium text-foreground underline underline-offset-4"
            href={signedIn ? "/app" : "/app/login"}
          >
            {signedIn ? t("auth.continueToAmbial") : t("auth.backToSignIn")}
          </Link>
        </p>
      </div>
    );
  }

  if (kind === "email-change") {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.emailChangeSuccessTitle")}</h1>
          <p className="mt-2 text-muted-foreground">{t("auth.emailChangeSuccessBody")}</p>
        </div>
        <Link
          href={signedIn ? "/app/account" : "/app/login"}
          className={buttonVariants({ variant: "primary", className: "w-full" })}
        >
          {signedIn ? t("auth.goToAccountSettings") : t("auth.signIn")}
        </Link>
      </div>
    );
  }

  if (kind === "verification" || (signedIn && emailVerified)) {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.verifyEmailSuccessTitle")}</h1>
          <p className="mt-2 text-muted-foreground">{t("auth.verifyEmailSuccessBody")}</p>
        </div>
        <Link
          href={signedIn ? "/app" : "/app/login"}
          className={buttonVariants({ variant: "primary", className: "w-full" })}
        >
          {signedIn ? t("auth.continueToAmbial") : t("auth.signIn")}
        </Link>
      </div>
    );
  }

  if (!emailConfigured) {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.verifyEmailTitle")}</h1>
        </div>
        <Feedback tone="warning" title={t("auth.verifyUnavailableTitle")}>
          {t("auth.verifyUnavailableBody")}
        </Feedback>
        <p className="text-center text-muted-foreground">
          <Link
            className="font-medium text-foreground underline underline-offset-4"
            href={signedIn ? "/app" : "/app/login"}
          >
            {signedIn ? t("auth.continueToAmbial") : t("auth.backToSignIn")}
          </Link>
        </p>
      </div>
    );
  }

  return (
    <div className="grid gap-6">
      <div>
        <h1>{t("auth.verifyEmailTitle")}</h1>
        <p className="mt-2 text-muted-foreground">{t("auth.verifyEmailPromptBody")}</p>
      </div>
      <form onSubmit={resend} className="grid gap-4">
        <TextField
          id="email"
          name="email"
          label={t("auth.email")}
          type="email"
          autoComplete="email"
          defaultValue={userEmail ?? ""}
          required
          maxLength={254}
          disabled={pending}
        />
        {notice ? <Feedback tone="success" title={notice} /> : null}
        {error ? <Feedback tone="danger" title={error} /> : null}
        <Button type="submit" variant="primary" loading={pending} className="w-full">
          {t("auth.resendVerification")}
        </Button>
      </form>
      <p className="text-center text-muted-foreground">
        <Link
          className="font-medium text-foreground underline underline-offset-4"
          href={signedIn ? "/app" : "/app/login"}
        >
          {signedIn ? t("auth.continueToAmbial") : t("auth.backToSignIn")}
        </Link>
      </p>
    </div>
  );
}
