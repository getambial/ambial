"use client";

import { t } from "@/i18n";

import Link from "next/link";
import { type FormEvent, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button-variants";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { authClient, isRateLimitedError } from "@/lib/auth-client";

export function ResetPasswordForm({
  token: initialToken,
  linkError,
}: {
  token: string | null;
  linkError: string | null;
}) {
  const [token] = useState(initialToken);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [completed, setCompleted] = useState(false);

  // Strip the single-use reset token from the address bar once captured in memory.
  useEffect(() => {
    if (!initialToken || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (url.searchParams.has("token")) {
      url.searchParams.delete("token");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
  }, [initialToken]);

  if (linkError || !token) {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.invalidResetLinkTitle")}</h1>
          <p className="mt-2 text-muted-foreground">{t("auth.invalidResetLinkBody")}</p>
        </div>
        <div className="grid gap-3">
          <Link
            href="/app/forgot-password"
            className={buttonVariants({ variant: "primary", className: "w-full" })}
          >
            {t("auth.requestNewResetLink")}
          </Link>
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

  if (completed) {
    return (
      <div className="grid gap-6">
        <div>
          <h1>{t("auth.passwordResetSuccessTitle")}</h1>
          <p className="mt-2 text-muted-foreground">{t("auth.passwordResetSuccessBody")}</p>
        </div>
        <Link
          href="/app/login"
          className={buttonVariants({ variant: "primary", className: "w-full" })}
        >
          {t("auth.signIn")}
        </Link>
      </div>
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const newPassword = String(form.get("newPassword") ?? "");
    const confirmPassword = String(form.get("confirmPassword") ?? "");

    if (newPassword.length < 12) {
      setError(t("auth.passwordTooShort"));
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t("auth.passwordsDoNotMatch"));
      return;
    }

    setPending(true);
    setError("");
    try {
      const result = await authClient.resetPassword({
        newPassword,
        token: token ?? "",
      });
      if (result.error) {
        const code = result.error.code ?? "";
        if (isRateLimitedError(result.error)) setError(t("auth.tooManyRequests"));
        else if (code === "PASSWORD_TOO_SHORT") setError(t("auth.passwordTooShort"));
        else if (code === "PASSWORD_TOO_LONG") setError(t("auth.passwordTooLong"));
        else if (code === "INVALID_TOKEN" || code === "TOKEN_EXPIRED") {
          setError(t("auth.invalidToken"));
        } else setError(t("auth.passwordResetFailed"));
        setPending(false);
        return;
      }
      setCompleted(true);
      setPending(false);
    } catch {
      setError(t("auth.connectionFailed"));
      setPending(false);
    }
  }

  return (
    <div className="grid gap-6">
      <div>
        <h1>{t("auth.resetPasswordTitle")}</h1>
        <p className="mt-2 text-muted-foreground">{t("auth.resetPasswordDescription")}</p>
      </div>
      <form onSubmit={submit} className="grid gap-4">
        <TextField
          id="newPassword"
          name="newPassword"
          label={t("auth.newPassword")}
          type="password"
          autoComplete="new-password"
          required
          minLength={12}
          maxLength={128}
          hint={t("auth.passwordHint")}
          disabled={pending}
        />
        <TextField
          id="confirmPassword"
          name="confirmPassword"
          label={t("auth.confirmPassword")}
          type="password"
          autoComplete="new-password"
          required
          minLength={12}
          maxLength={128}
          disabled={pending}
        />
        {error ? <Feedback tone="danger" title={error} /> : null}
        <Button type="submit" variant="primary" loading={pending} className="mt-2 w-full">
          {t("auth.updatePassword")}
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
