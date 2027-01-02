"use client";

import { t } from "@/i18n";

import { ArrowLeft, Laptop, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";

import { AmbialLogo } from "@/components/brand/ambial-logo";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { SignOutButton } from "@/features/shell/sign-out-button";
import { authClient, isRateLimitedError } from "@/lib/auth-client";
import { formatDate } from "@/lib/format";

export type AccountSessionItem = {
  id: string;
  isCurrent: boolean;
  deviceLabel: string;
  ipAddress: string | null;
  createdAtIso: string;
  expiresAtIso: string;
};

type SessionActionResult = { ok: true } | { ok: false; error: string };

export function AccountScreen({
  user,
  emailConfigured,
  sessions: initialSessions,
  backHref,
  revokeSession,
  revokeOtherSessions,
}: {
  user: {
    name: string;
    email: string;
    emailVerified: boolean;
  };
  emailConfigured: boolean;
  sessions: AccountSessionItem[];
  backHref: string;
  revokeSession: (sessionId: string) => Promise<SessionActionResult>;
  revokeOtherSessions: () => Promise<SessionActionResult>;
}) {
  const router = useRouter();

  // Profile state
  const [name, setName] = useState(user.name);
  const [profilePending, setProfilePending] = useState(false);
  const [profileNotice, setProfileNotice] = useState("");
  const [profileError, setProfileError] = useState("");

  // Verification resend state
  const [verifyPending, setVerifyPending] = useState(false);
  const [verifyNotice, setVerifyNotice] = useState("");
  const [verifyError, setVerifyError] = useState("");

  // Change email state
  const [newEmail, setNewEmail] = useState("");
  const [emailPending, setEmailPending] = useState(false);
  const [emailNotice, setEmailNotice] = useState("");
  const [emailError, setEmailError] = useState("");

  // Change password state
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOthersOnReset, setRevokeOthersOnReset] = useState(true);
  const [passwordPending, setPasswordPending] = useState(false);
  const [passwordNotice, setPasswordNotice] = useState("");
  const [passwordError, setPasswordError] = useState("");

  // Sessions state
  const [sessions, setSessions] = useState(initialSessions);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);
  const [sessionNotice, setSessionNotice] = useState("");
  const [sessionError, setSessionError] = useState("");

  useEffect(() => {
    setName(user.name);
  }, [user.name]);

  useEffect(() => {
    setSessions(initialSessions);
  }, [initialSessions]);

  const otherSessionCount = sessions.filter((s) => !s.isCurrent).length;
  const emailChangeBlocked = !emailConfigured && user.emailVerified;

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProfileNotice("");
    setProfileError("");
    const trimmed = name.trim();
    if (!trimmed) {
      setProfileError(t("account.nameRequired"));
      return;
    }
    setProfilePending(true);
    try {
      const result = await authClient.updateUser({ name: trimmed });
      if (result.error) {
        setProfileError(t("account.profileSaveFailed"));
        setProfilePending(false);
        return;
      }
      setProfileNotice(t("account.profileSaved"));
      setProfilePending(false);
      router.refresh();
    } catch {
      setProfileError(t("auth.connectionFailed"));
      setProfilePending(false);
    }
  }

  async function sendVerification() {
    setVerifyPending(true);
    setVerifyNotice("");
    setVerifyError("");
    try {
      const result = await authClient.sendVerificationEmail({
        email: user.email,
        callbackURL: "/app/verify-email?kind=verification",
      });
      if (result.error) {
        if (isRateLimitedError(result.error)) setVerifyError(t("auth.tooManyRequests"));
        else setVerifyError(t("account.verificationSendFailed"));
      } else {
        setVerifyNotice(t("account.verificationSent"));
      }
    } catch {
      setVerifyError(t("auth.connectionFailed"));
    } finally {
      setVerifyPending(false);
    }
  }

  async function submitEmailChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setEmailNotice("");
    setEmailError("");
    const trimmed = newEmail.trim().toLowerCase();
    if (!trimmed) return;
    if (trimmed === user.email.toLowerCase()) {
      setEmailError(t("account.changeEmailSameError"));
      return;
    }
    setEmailPending(true);
    try {
      const result = await authClient.changeEmail({
        newEmail: trimmed,
        callbackURL: "/app/verify-email?kind=email-change",
      });
      if (result.error) {
        const code = result.error.code ?? "";
        if (isRateLimitedError(result.error)) setEmailError(t("auth.tooManyRequests"));
        else if (code === "INVALID_EMAIL") setEmailError(t("auth.invalidEmail"));
        else setEmailError(t("account.changeEmailFailed"));
        setEmailPending(false);
        return;
      }
      setNewEmail("");
      if (!emailConfigured && !user.emailVerified) {
        const fresh = await authClient.getSession().catch(() => null);
        const updatedEmail = fresh?.data?.user?.email?.toLowerCase();
        setEmailNotice(
          updatedEmail === trimmed
            ? t("account.changeEmailUpdated")
            : t("account.changeEmailUnavailableNoMail"),
        );
      } else {
        setEmailNotice(t("account.changeEmailConfirmationSent"));
      }
      setEmailPending(false);
      router.refresh();
    } catch {
      setEmailError(t("auth.connectionFailed"));
      setEmailPending(false);
    }
  }

  async function submitPasswordChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPasswordNotice("");
    setPasswordError("");
    if (newPassword.length < 12) {
      setPasswordError(t("auth.passwordTooShort"));
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError(t("account.passwordMismatch"));
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError(t("account.passwordSameAsCurrent"));
      return;
    }
    setPasswordPending(true);
    try {
      const result = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: revokeOthersOnReset,
      });
      if (result.error) {
        const code = result.error.code ?? "";
        if (isRateLimitedError(result.error)) setPasswordError(t("auth.tooManyRequests"));
        else if (code === "INVALID_PASSWORD") setPasswordError(t("account.passwordInvalidCurrent"));
        else if (code === "PASSWORD_TOO_SHORT") setPasswordError(t("auth.passwordTooShort"));
        else if (code === "PASSWORD_TOO_LONG") setPasswordError(t("auth.passwordTooLong"));
        else setPasswordError(t("account.passwordChangeFailed"));
        setPasswordPending(false);
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordNotice(t("account.passwordChanged"));
      setPasswordPending(false);
      if (revokeOthersOnReset) {
        setSessions((prev) => prev.filter((item) => item.isCurrent));
        router.refresh();
      }
    } catch {
      setPasswordError(t("auth.connectionFailed"));
      setPasswordPending(false);
    }
  }

  async function handleRevokeSession(sessionId: string) {
    setRevokingId(sessionId);
    setSessionNotice("");
    setSessionError("");
    try {
      const result = await revokeSession(sessionId);
      if (!result.ok) {
        setSessionError(result.error);
      } else {
        setSessions((prev) => prev.filter((item) => item.id !== sessionId));
        setSessionNotice(t("account.sessionRevoked"));
        router.refresh();
      }
    } catch {
      setSessionError(t("account.sessionRevokeFailed"));
    } finally {
      setRevokingId(null);
    }
  }

  async function handleRevokeOtherSessions() {
    setRevokingOthers(true);
    setSessionNotice("");
    setSessionError("");
    try {
      const result = await revokeOtherSessions();
      if (!result.ok) {
        setSessionError(result.error);
      } else {
        setSessions((prev) => prev.filter((item) => item.isCurrent));
        setSessionNotice(t("account.otherSessionsRevoked"));
        router.refresh();
      }
    } catch {
      setSessionError(t("account.sessionRevokeFailed"));
    } finally {
      setRevokingOthers(false);
    }
  }

  return (
    <div className="min-h-dvh bg-shell">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-4 px-5 py-4 sm:px-8">
          <div className="flex items-center gap-4">
            <Link href={backHref} aria-label={t("auth.ambialHome")}>
              <AmbialLogo width={96} />
            </Link>
            <Link
              href={backHref}
              className="inline-flex items-center gap-1.5 text-caption font-medium text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              {t("account.backToWorkspace")}
            </Link>
          </div>
          <SignOutButton />
        </div>
      </header>

      <main id="main" className="mx-auto grid max-w-3xl gap-6 px-5 py-8 sm:px-8">
        <div>
          <h1>{t("account.title")}</h1>
          <p className="mt-1 text-muted-foreground">{t("account.description")}</p>
        </div>

        {/* Profile & email verification */}
        <Card>
          <CardHeader>
            <CardTitle>{t("account.profileTitle")}</CardTitle>
          </CardHeader>
          <CardBody className="grid gap-6">
            <form onSubmit={saveProfile} className="grid max-w-md gap-4">
              <TextField
                id="account-name"
                name="name"
                label={t("account.displayName")}
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                maxLength={100}
                disabled={profilePending}
              />
              {profileNotice ? <Feedback tone="success" title={profileNotice} /> : null}
              {profileError ? <Feedback tone="danger" title={profileError} /> : null}
              <div>
                <Button type="submit" variant="primary" size="sm" loading={profilePending}>
                  {t("account.saveProfile")}
                </Button>
              </div>
            </form>

            <div className="grid gap-3 border-t border-border pt-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-caption font-medium text-muted-foreground">
                    {t("account.emailStatusLabel")}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <span className="break-all font-medium text-foreground">{user.email}</span>
                    <Badge tone={user.emailVerified ? "success" : "warning"}>
                      {user.emailVerified ? t("account.verified") : t("account.unverified")}
                    </Badge>
                  </div>
                </div>
                {!user.emailVerified && emailConfigured ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    loading={verifyPending}
                    onClick={sendVerification}
                  >
                    {t("account.sendVerificationEmail")}
                  </Button>
                ) : null}
              </div>
              {verifyNotice ? <Feedback tone="success" title={verifyNotice} /> : null}
              {verifyError ? <Feedback tone="danger" title={verifyError} /> : null}
            </div>
          </CardBody>
        </Card>

        {/* Change email */}
        <Card>
          <CardHeader>
            <CardTitle>{t("account.emailSectionTitle")}</CardTitle>
          </CardHeader>
          <CardBody className="grid gap-4">
            {emailChangeBlocked ? (
              <Feedback tone="warning" title={t("account.changeEmailNoMailVerifiedWarning")} />
            ) : (
              <p className="text-caption text-muted-foreground">
                {emailConfigured
                  ? user.emailVerified
                    ? t("account.changeEmailVerifiedHint")
                    : t("account.changeEmailUnverifiedWithMailHint")
                  : t("account.changeEmailNoMailUnverifiedHint")}
              </p>
            )}
            <form onSubmit={submitEmailChange} className="grid max-w-md gap-4">
              <TextField
                id="account-new-email"
                name="newEmail"
                type="email"
                label={t("account.newEmail")}
                autoComplete="email"
                value={newEmail}
                onChange={(event) => setNewEmail(event.target.value)}
                required
                maxLength={254}
                disabled={emailPending || emailChangeBlocked}
              />
              {emailNotice ? <Feedback tone="success" title={emailNotice} /> : null}
              {emailError ? <Feedback tone="danger" title={emailError} /> : null}
              <div>
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  loading={emailPending}
                  disabled={emailChangeBlocked}
                >
                  {t("account.updateEmail")}
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>

        {/* Change password */}
        <Card>
          <CardHeader>
            <CardTitle>{t("account.passwordSectionTitle")}</CardTitle>
          </CardHeader>
          <CardBody>
            <form onSubmit={submitPasswordChange} className="grid max-w-md gap-4">
              <TextField
                id="account-current-password"
                name="currentPassword"
                type="password"
                label={t("account.currentPassword")}
                autoComplete="current-password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                required
                maxLength={128}
                disabled={passwordPending}
              />
              <TextField
                id="account-new-password"
                name="newPassword"
                type="password"
                label={t("account.newPassword")}
                autoComplete="new-password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                required
                minLength={12}
                maxLength={128}
                hint={t("account.passwordHint")}
                disabled={passwordPending}
              />
              <TextField
                id="account-confirm-password"
                name="confirmPassword"
                type="password"
                label={t("account.confirmNewPassword")}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
                minLength={12}
                maxLength={128}
                disabled={passwordPending}
              />
              <label className="flex items-center gap-2.5 text-body text-foreground">
                <input
                  type="checkbox"
                  checked={revokeOthersOnReset}
                  onChange={(event) => setRevokeOthersOnReset(event.target.checked)}
                  disabled={passwordPending}
                  className="size-4 rounded border-border-strong accent-primary"
                />
                <span>{t("account.revokeOtherSessionsOnPasswordChange")}</span>
              </label>
              {passwordNotice ? <Feedback tone="success" title={passwordNotice} /> : null}
              {passwordError ? <Feedback tone="danger" title={passwordError} /> : null}
              <div>
                <Button type="submit" variant="secondary" size="sm" loading={passwordPending}>
                  {t("account.changePassword")}
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>

        {/* Active sessions */}
        <Card>
          <CardHeader>
            <CardTitle>{t("account.sessionsSectionTitle")}</CardTitle>
            {otherSessionCount > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                loading={revokingOthers}
                onClick={handleRevokeOtherSessions}
              >
                {t("account.signOutOtherDevices")}
              </Button>
            ) : null}
          </CardHeader>
          <CardBody className="grid gap-4">
            {sessionNotice ? <Feedback tone="success" title={sessionNotice} /> : null}
            {sessionError ? <Feedback tone="danger" title={sessionError} /> : null}
            {sessions.length === 0 ? (
              <p className="text-muted-foreground">{t("account.noSessions")}</p>
            ) : (
              <ul className="divide-y divide-border">
                {sessions.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <span className="mt-0.5 text-muted-foreground" aria-hidden="true">
                        {item.isCurrent ? (
                          <ShieldCheck className="size-4 text-success" />
                        ) : (
                          <Laptop className="size-4" />
                        )}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{item.deviceLabel}</span>
                          {item.isCurrent ? (
                            <Badge tone="success">{t("account.currentSession")}</Badge>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-caption text-muted-foreground">
                          {t("account.sessionSignedInOn", {
                            date: formatDate(item.createdAtIso.slice(0, 10)),
                          })}
                          {item.ipAddress ? ` · ${item.ipAddress}` : ""}
                          {" · "}
                          {t("account.sessionExpiresOn", {
                            date: formatDate(item.expiresAtIso.slice(0, 10)),
                          })}
                        </p>
                      </div>
                    </div>
                    {!item.isCurrent ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        loading={revokingId === item.id}
                        disabled={revokingOthers || (revokingId !== null && revokingId !== item.id)}
                        onClick={() => handleRevokeSession(item.id)}
                      >
                        {t("account.revokeSession")}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      </main>
    </div>
  );
}
