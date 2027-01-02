import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../scripts/migrate.mjs";
import { createAuth, isEmailVerificationRequired, isSignUpOpen, withSignUpGate } from "./auth";
import type { EmailMessage, EmailTransport } from "./email";
import { findUserSessionTokenById, listActiveUserSessions } from "./session";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const VALID_SECRET = "b".repeat(32);
const VALID_URL = "http://localhost:3000";

function createRecordingTransport() {
  const sent: EmailMessage[] = [];
  const transport: EmailTransport = {
    provider: "resend",
    async send(message) {
      sent.push(message);
      return { provider: "resend", messageId: `msg-${sent.length}` };
    },
  };
  return { sent, transport };
}

function extractLinkFromText(text: string): string {
  const match = /https?:\/\/[^\s]+/.exec(text);
  if (!match?.[0]) throw new Error(`Expected link in email text:\n${text}`);
  return match[0];
}

describe.skipIf(!databaseUrl)("Auth env vars, signup gate, and transactional email flows", () => {
  const schema = `auth_signup_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const envBackup: Record<string, string | undefined> = {};
  const envKeys = [
    "AMBIAL_SECRET",
    "AMBIAL_URL",
    "AMBIAL_ALLOW_SIGNUP",
    "AMBIAL_REQUIRE_EMAIL_VERIFICATION",
    "AMBIAL_EMAIL_FROM",
    "AMBIAL_RESEND_API_KEY",
    "AMBIAL_SMTP_HOST",
  ] as const;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  beforeEach(async () => {
    for (const key of envKeys) envBackup[key] = process.env[key];
    process.env.AMBIAL_SECRET = VALID_SECRET;
    process.env.AMBIAL_URL = VALID_URL;
    delete process.env.AMBIAL_ALLOW_SIGNUP;
    delete process.env.AMBIAL_REQUIRE_EMAIL_VERIFICATION;
    delete process.env.AMBIAL_EMAIL_FROM;
    delete process.env.AMBIAL_RESEND_API_KEY;
    delete process.env.AMBIAL_SMTP_HOST;
    await database.query('TRUNCATE "user", "verification", "rateLimit" CASCADE');
  });

  afterEach(() => {
    for (const key of envKeys) {
      const value = envBackup[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("requires AMBIAL_SECRET (32+ chars), AMBIAL_URL, and outbound email when verification is forced", () => {
    process.env.AMBIAL_SECRET = "too-short";
    expect(() => createAuth(database, { emailTransport: null })).toThrow(/AMBIAL_SECRET/);

    process.env.AMBIAL_SECRET = VALID_SECRET;
    delete process.env.AMBIAL_URL;
    expect(() => createAuth(database, { emailTransport: null })).toThrow(/AMBIAL_URL/);

    process.env.AMBIAL_URL = VALID_URL;
    process.env.AMBIAL_REQUIRE_EMAIL_VERIFICATION = "true";
    expect(() => createAuth(database, { emailTransport: null })).toThrow(
      /AMBIAL_REQUIRE_EMAIL_VERIFICATION/,
    );
  });

  it("resolves email verification policy cleanly across self-hosted and hosted defaults", () => {
    expect(isEmailVerificationRequired({}, false)).toBe(false);
    expect(isEmailVerificationRequired({}, true)).toBe(false);
    expect(isEmailVerificationRequired({ AMBIAL_ALLOW_SIGNUP: "true" }, false)).toBe(false);
    expect(isEmailVerificationRequired({ AMBIAL_ALLOW_SIGNUP: "true" }, true)).toBe(true);
    expect(
      isEmailVerificationRequired(
        { AMBIAL_ALLOW_SIGNUP: "true", AMBIAL_REQUIRE_EMAIL_VERIFICATION: "false" },
        true,
      ),
    ).toBe(false);
    expect(isEmailVerificationRequired({ AMBIAL_REQUIRE_EMAIL_VERIFICATION: "true" }, true)).toBe(
      true,
    );
  });

  it("allows the first owner signup on an empty DB, then closes registration automatically", async () => {
    const auth = createAuth(database, { emailTransport: null });
    expect(await isSignUpOpen(database)).toBe(true);

    const first = await withSignUpGate(
      database,
      () =>
        auth.api.signUpEmail({
          body: {
            email: "owner@example.test",
            password: "correct-horse-battery-staple",
            name: "First Owner",
          },
        }),
      () => "closed" as const,
    );
    expect(first).not.toBe("closed");
    expect(await isSignUpOpen(database)).toBe(false);

    // HTTP-layer advisory gate blocks subsequent public signup attempts
    const gated = await withSignUpGate(
      database,
      () => Promise.resolve("allowed" as const),
      () => "closed" as const,
    );
    expect(gated).toBe("closed");

    // Better Auth database hook also blocks direct programmatic sign-up calls
    await expect(
      auth.api.signUpEmail({
        body: {
          email: "second@example.test",
          password: "correct-horse-battery-staple",
          name: "Second User",
        },
      }),
    ).rejects.toThrow(/registration is closed/i);
  });

  it("serialises concurrent first-user signups so only one account can be created", async () => {
    const auth = createAuth(database, { emailTransport: null });
    const attempt = (email: string) =>
      withSignUpGate(
        database,
        async () => {
          await auth.api.signUpEmail({
            body: {
              email,
              password: "correct-horse-battery-staple",
              name: email,
            },
          });
          return "created" as const;
        },
        () => "closed" as const,
      );

    const results = await Promise.all([
      attempt("racer-1@example.test"),
      attempt("racer-2@example.test"),
      attempt("racer-3@example.test"),
    ]);

    expect(results.filter((r) => r === "created")).toHaveLength(1);
    expect(results.filter((r) => r === "closed")).toHaveLength(2);
    const users = await database.query('SELECT email FROM "user"');
    expect(users.rowCount).toBe(1);
  });

  it("keeps signup open for multiple users when AMBIAL_ALLOW_SIGNUP=true", async () => {
    process.env.AMBIAL_ALLOW_SIGNUP = "true";
    const auth = createAuth(database, { emailTransport: null });

    await auth.api.signUpEmail({
      body: {
        email: "u1@example.test",
        password: "correct-horse-battery-staple",
        name: "User One",
      },
    });
    expect(await isSignUpOpen(database)).toBe(true);

    const second = await withSignUpGate(
      database,
      () =>
        auth.api.signUpEmail({
          body: {
            email: "u2@example.test",
            password: "correct-horse-battery-staple",
            name: "User Two",
          },
        }),
      () => "closed" as const,
    );
    expect(second).not.toBe("closed");
    const users = await database.query('SELECT email FROM "user"');
    expect(users.rowCount).toBe(2);
  });

  it("runs password reset end to end, revokes existing sessions, and stays non-enumerating on unknown emails or delivery errors", async () => {
    const { sent, transport } = createRecordingTransport();
    const auth = createAuth(database, { emailTransport: transport });

    const created = await auth.api.signUpEmail({
      body: {
        email: "reset-me@example.test",
        password: "initial-password-1234",
        name: "Reset Owner",
      },
    });
    expect(created.token).toBeTruthy();

    // Unknown email succeeds silently without sending email.
    const unknownRes = await auth.api.requestPasswordReset({
      body: {
        email: "nobody@example.test",
        redirectTo: "/app/reset-password",
      },
    });
    expect(unknownRes.status).toBe(true);
    expect(sent.filter((m) => m.subject.includes("Reset"))).toHaveLength(0);

    // Known email receives reset email with callback URL.
    const resetRes = await auth.api.requestPasswordReset({
      body: {
        email: "reset-me@example.test",
        redirectTo: "/app/reset-password",
      },
    });
    expect(resetRes.status).toBe(true);
    const resetEmail = sent.find((m) => m.subject === "Reset your Ambial password");
    expect(resetEmail).toBeDefined();
    expect(resetEmail?.to).toBe("reset-me@example.test");

    const resetLink = new URL(extractLinkFromText(resetEmail?.text ?? ""));
    const token = resetLink.pathname.split("/").pop();
    expect(token).toBeTruthy();
    expect(resetLink.searchParams.get("callbackURL")).toBe("/app/reset-password");

    const sessionsBefore = await database.query('SELECT id FROM "session"');
    expect(sessionsBefore.rowCount).toBeGreaterThanOrEqual(1);

    await auth.api.resetPassword({
      body: {
        token: token as string,
        newPassword: "brand-new-password-5678",
      },
    });

    // Existing sessions must be revoked on password reset.
    const sessionsAfter = await database.query('SELECT id FROM "session"');
    expect(sessionsAfter.rowCount).toBe(0);

    // Old password rejected, new password accepted.
    await expect(
      auth.api.signInEmail({
        body: {
          email: "reset-me@example.test",
          password: "initial-password-1234",
        },
      }),
    ).rejects.toThrow();

    const signedIn = await auth.api.signInEmail({
      body: {
        email: "reset-me@example.test",
        password: "brand-new-password-5678",
      },
    });
    expect(signedIn.user.email).toBe("reset-me@example.test");

    // Provider error on password reset must not throw an enumeration error.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenAuth = createAuth(database, {
      emailTransport: {
        provider: "smtp",
        async send() {
          throw new Error("SMTP connection refused");
        },
      },
    });
    const failedRes = await brokenAuth.api.requestPasswordReset({
      body: {
        email: "reset-me@example.test",
        redirectTo: "/app/reset-password",
      },
    });
    expect(failedRes.status).toBe(true);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("enforces email verification when public signup and email are configured, then allows sign-in after verification", async () => {
    process.env.AMBIAL_ALLOW_SIGNUP = "true";
    const { sent, transport } = createRecordingTransport();
    const auth = createAuth(database, { emailTransport: transport });

    const signedUp = await auth.api.signUpEmail({
      body: {
        email: "verify-me@example.test",
        password: "correct-horse-battery-staple",
        name: "Verified User",
        callbackURL: "/app/verify-email?kind=verification",
      },
    });
    expect(signedUp.token).toBeNull();

    // Unverified user cannot sign in while verification is required.
    await expect(
      auth.api.signInEmail({
        body: {
          email: "verify-me@example.test",
          password: "correct-horse-battery-staple",
        },
      }),
    ).rejects.toThrow(/verif/i);

    const verifyEmail = sent.find((m) => m.subject === "Verify your Ambial email address");
    expect(verifyEmail).toBeDefined();
    const verifyUrl = new URL(extractLinkFromText(verifyEmail?.text ?? ""));
    const verifyToken = verifyUrl.searchParams.get("token");
    expect(verifyToken).toBeTruthy();

    await auth.api.verifyEmail({ query: { token: verifyToken as string } });

    const signedIn = await auth.api.signInEmail({
      body: {
        email: "verify-me@example.test",
        password: "correct-horse-battery-staple",
      },
    });
    expect(signedIn.user.emailVerified).toBe(true);
  });

  it("handles verified two-step email change with email transport and immediate unverified change without email", async () => {
    process.env.AMBIAL_ALLOW_SIGNUP = "true";

    // 1) Unverified user without outbound email can update email immediately.
    const noMailAuth = createAuth(database, { emailTransport: null });
    const signUpRes = await noMailAuth.api.signUpEmail({
      body: {
        email: "typo@example.test",
        password: "correct-horse-battery-staple",
        name: "Self Hoster",
      },
      asResponse: true,
    });
    const noMailCookie = signUpRes.headers.get("set-cookie") ?? "";
    const immediateChange = await noMailAuth.api.changeEmail({
      headers: new Headers({ cookie: noMailCookie }),
      body: { newEmail: "fixed@example.test" },
    });
    expect(immediateChange.status).toBe(true);
    const updatedRow = await database.query('SELECT email FROM "user" WHERE email = $1', [
      "fixed@example.test",
    ]);
    expect(updatedRow.rowCount).toBe(1);

    // 2) Verified user with outbound email follows two-step confirmation -> new-email verification.
    const { sent, transport } = createRecordingTransport();
    const mailAuth = createAuth(database, { emailTransport: transport });
    await database.query('UPDATE "user" SET "emailVerified" = true WHERE email = $1', [
      "fixed@example.test",
    ]);

    const changeRes = await mailAuth.api.changeEmail({
      headers: new Headers({ cookie: noMailCookie }),
      body: {
        newEmail: "next@example.test",
        callbackURL: "/app/verify-email?kind=email-change",
      },
    });
    expect(changeRes.status).toBe(true);

    // Step 1 confirmation sent to current address; DB email not changed yet.
    const confirmEmail = sent.find((m) => m.subject === "Confirm your Ambial email change");
    expect(confirmEmail?.to).toBe("fixed@example.test");
    const stillOld = await database.query('SELECT email FROM "user" WHERE email = $1', [
      "fixed@example.test",
    ]);
    expect(stillOld.rowCount).toBe(1);

    const confirmUrl = new URL(extractLinkFromText(confirmEmail?.text ?? ""));
    const confirmToken = confirmUrl.searchParams.get("token");
    expect(confirmToken).toBeTruthy();

    await mailAuth.api.verifyEmail({
      headers: new Headers({ cookie: noMailCookie }),
      query: { token: confirmToken as string },
    });

    // Step 2 verification sent to new address.
    const newAddrVerify = sent.find(
      (m) => m.to === "next@example.test" && m.subject === "Verify your Ambial email address",
    );
    expect(newAddrVerify).toBeDefined();
    const newAddrUrl = new URL(extractLinkFromText(newAddrVerify?.text ?? ""));
    const newAddrToken = newAddrUrl.searchParams.get("token");
    expect(newAddrToken).toBeTruthy();

    await mailAuth.api.verifyEmail({
      headers: new Headers({ cookie: noMailCookie }),
      query: { token: newAddrToken as string },
    });

    const finalRow = await database.query(
      'SELECT email, "emailVerified" FROM "user" WHERE email = $1',
      ["next@example.test"],
    );
    expect(finalRow.rowCount).toBe(1);
    expect(finalRow.rows[0]?.emailVerified).toBe(true);
  });

  it("does not block first self-hosted owner sign-up when optional verification email fails to deliver", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const auth = createAuth(database, {
      emailTransport: {
        provider: "smtp",
        async send() {
          throw new Error("SMTP unreachable");
        },
      },
    });

    const created = await auth.api.signUpEmail({
      body: {
        email: "selfhost@example.test",
        password: "correct-horse-battery-staple",
        name: "Owner",
      },
      headers: new Headers(),
    });
    expect(created.user.email).toBe("selfhost@example.test");
    errorSpy.mockRestore();
  });

  it("lists and revokes sessions even when the current session is older than 24 hours", async () => {
    const auth = createAuth(database, { emailTransport: null });
    const firstSignUp = await auth.api.signUpEmail({
      body: {
        email: "aged-session@example.test",
        password: "correct-horse-battery-staple",
        name: "Aged Session User",
      },
      asResponse: true,
    });
    const firstCookie = firstSignUp.headers.get("set-cookie") ?? "";

    await auth.api.signInEmail({
      body: {
        email: "aged-session@example.test",
        password: "correct-horse-battery-staple",
      },
    });

    const currentSession = await auth.api.getSession({
      headers: new Headers({ cookie: firstCookie }),
    });
    expect(currentSession).not.toBeNull();
    if (!currentSession) throw new Error("Expected active session");

    // Backdate createdAt by 2 days (> Better Auth's 24h freshAge).
    await database.query(
      `UPDATE "session" SET "createdAt" = NOW() - INTERVAL '2 days' WHERE "token" = $1`,
      [currentSession.session.token],
    );

    const listed = await listActiveUserSessions(
      currentSession.user.id,
      currentSession.session.token,
      database,
    );
    expect(listed).toHaveLength(2);
    const other = listed.find((s) => !s.isCurrent);
    expect(other).toBeDefined();
    if (!other) throw new Error("Expected second session");

    const otherToken = await findUserSessionTokenById(currentSession.user.id, other.id, database);
    expect(otherToken).toBeTruthy();
    if (!otherToken) throw new Error("Expected other session token");

    await auth.api.revokeSession({
      headers: new Headers({ cookie: firstCookie }),
      body: { token: otherToken },
    });

    const remaining = await listActiveUserSessions(
      currentSession.user.id,
      currentSession.session.token,
      database,
    );
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.isCurrent).toBe(true);
  });

  it("keeps unauthenticated /send-verification-email non-enumerating on delivery failure while surfacing errors to authenticated sessions", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const auth = createAuth(database, {
      emailTransport: {
        provider: "smtp",
        async send() {
          throw new Error("SMTP down");
        },
      },
    });

    const signUpRes = await auth.api.signUpEmail({
      body: {
        email: "unverified-probe@example.test",
        password: "correct-horse-battery-staple",
        name: "Probe User",
      },
      asResponse: true,
    });
    const cookie = signUpRes.headers.get("set-cookie") ?? "";

    const unknownReq = new Request(`${VALID_URL}/app/api/auth/send-verification-email`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
      body: JSON.stringify({ email: "nonexistent@example.test" }),
    });
    const existingReq = new Request(`${VALID_URL}/app/api/auth/send-verification-email`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.11" },
      body: JSON.stringify({ email: "unverified-probe@example.test" }),
    });
    const unknownRes = await auth.handler(unknownReq);
    const existingRes = await auth.handler(existingReq);
    expect(unknownRes.status).toBe(200);
    expect(existingRes.status).toBe(200);

    const authedReq = new Request(`${VALID_URL}/app/api/auth/send-verification-email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        "x-forwarded-for": "198.51.100.12",
      },
      body: JSON.stringify({ email: "unverified-probe@example.test" }),
    });
    const authedRes = await auth.handler(authedReq);
    expect(authedRes.status).toBe(503);
    const authedBody = (await authedRes.json()) as { code?: string };
    expect(authedBody.code).toBe("EMAIL_DELIVERY_FAILED");

    errorSpy.mockRestore();
  });

  it("enforces PostgreSQL-backed rate limiting on /request-password-reset", async () => {
    const { transport } = createRecordingTransport();
    const auth = createAuth(database, { emailTransport: transport });

    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const req = new Request(`${VALID_URL}/app/api/auth/request-password-reset`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.42",
        },
        body: JSON.stringify({
          email: "nobody@example.test",
          redirectTo: "/app/reset-password",
        }),
      });
      const res = await auth.handler(req);
      statuses.push(res.status);
    }

    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses[5]).toBe(429);
  });
});
