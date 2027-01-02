import "server-only";

import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import type { Pool } from "pg";
import { allowedOrigins } from "./auth-origins";
import { getDatabase } from "./database";
import {
  createEmailTransportFromEnv,
  type EmailTransport,
  getEmailAvailability,
  renderChangeEmailConfirmationEmail,
  renderEmailVerificationEmail,
  renderPasswordResetEmail,
  sanitizeProviderError,
} from "./email";

let auth: ReturnType<typeof createAuth> | undefined;

const FIRST_USER_SIGNUP_LOCK_KEY = 617_482_901;
const PASSWORD_RESET_EXPIRES_IN_SECONDS = 60 * 60;
const EMAIL_VERIFICATION_EXPIRES_IN_SECONDS = 24 * 60 * 60;

export type AuthEmailCapabilities = {
  emailConfigured: boolean;
  requireEmailVerification: boolean;
};

export type CreateAuthOptions = {
  /** Override email transport in tests (`null` simulates unconfigured outbound email). */
  emailTransport?: EmailTransport | null;
};

export function isPublicSignUpAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.AMBIAL_ALLOW_SIGNUP === "true";
}

/**
 * Resolves whether email verification is required before sign-in:
 * - Explicit `AMBIAL_REQUIRE_EMAIL_VERIFICATION=true|false` always wins.
 * - Otherwise defaults to `true` when public sign-up (`AMBIAL_ALLOW_SIGNUP=true`) and
 *   outbound email are both enabled, and `false` for self-hosted single-owner installs.
 */
export function isEmailVerificationRequired(
  env: Record<string, string | undefined> = process.env,
  emailConfigured: boolean = getEmailAvailability(env).configured,
): boolean {
  const explicit = env.AMBIAL_REQUIRE_EMAIL_VERIFICATION?.trim().toLowerCase();
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  return isPublicSignUpAllowed(env) && emailConfigured;
}

export function getAuthEmailCapabilities(
  env: Record<string, string | undefined> = process.env,
): AuthEmailCapabilities {
  const emailConfigured = getEmailAvailability(env).configured;
  return {
    emailConfigured,
    requireEmailVerification: isEmailVerificationRequired(env, emailConfigured),
  };
}

export async function hasAnyUser(database: Pool = getDatabase()): Promise<boolean> {
  const result = await database.query('SELECT 1 FROM "user" LIMIT 1');
  return (result.rowCount ?? 0) > 0;
}

/**
 * Self-hoster-friendly default: when AMBIAL_ALLOW_SIGNUP is unset/false, registration
 * stays open until the first owner account is created, then closes automatically.
 */
export async function isSignUpOpen(database: Pool = getDatabase()): Promise<boolean> {
  if (isPublicSignUpAllowed()) return true;
  return !(await hasAnyUser(database));
}

/**
 * Serialises public sign-up requests across connections/replicas when AMBIAL_ALLOW_SIGNUP
 * is false so two concurrent requests on a fresh install cannot both register.
 */
export async function withSignUpGate<T, C = T>(
  database: Pool,
  run: () => Promise<T>,
  onClosed: () => C,
): Promise<T | C> {
  if (isPublicSignUpAllowed()) return run();
  const client = await database.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [FIRST_USER_SIGNUP_LOCK_KEY]);
    const existing = await client.query('SELECT 1 FROM "user" LIMIT 1');
    if ((existing.rowCount ?? 0) > 0) return onClosed();
    return await run();
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1)", [FIRST_USER_SIGNUP_LOCK_KEY])
      .catch(() => {});
    client.release();
  }
}

function withDefaultCallbackUrl(rawUrl: string, fallbackCallbackPath: string): string {
  const parsed = new URL(rawUrl);
  const current = parsed.searchParams.get("callbackURL");
  if (!current || current === "/") {
    parsed.searchParams.set("callbackURL", fallbackCallbackPath);
  }
  return parsed.href;
}

function resolveAuthTransport(options?: CreateAuthOptions): EmailTransport | null {
  if (options && "emailTransport" in options) {
    return options.emailTransport ?? null;
  }
  return getEmailAvailability().configured ? createEmailTransportFromEnv() : null;
}

export function createAuth(database: Pool = getDatabase(), options?: CreateAuthOptions) {
  const secret = process.env.AMBIAL_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("AMBIAL_SECRET must contain at least 32 characters.");
  }
  const baseURL = process.env.AMBIAL_URL;
  if (!baseURL) throw new Error("AMBIAL_URL is required.");

  const emailTransport = resolveAuthTransport(options);
  const emailConfigured = emailTransport !== null;
  const requireEmailVerification = isEmailVerificationRequired(process.env, emailConfigured);

  if (requireEmailVerification && !emailConfigured) {
    throw new Error(
      "AMBIAL_REQUIRE_EMAIL_VERIFICATION=true requires outbound email configuration (AMBIAL_EMAIL_FROM and Resend or SMTP).",
    );
  }

  // Declared ahead of callbacks so sendVerificationEmail can check whether a failing
  // /send-verification-email request belongs to an authenticated user (zero enumeration oracle).
  const authInstance = betterAuth({
    appName: "Ambial",
    basePath: "/app/api/auth",
    baseURL,
    trustedOrigins: allowedOrigins(
      baseURL,
      process.env.NODE_ENV,
      process.env.AMBIAL_TRUSTED_ORIGINS,
    ),
    secret,
    database,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      requireEmailVerification,
      resetPasswordTokenExpiresIn: PASSWORD_RESET_EXPIRES_IN_SECONDS,
      revokeSessionsOnPasswordReset: true,
      ...(emailTransport
        ? {
            sendResetPassword: async ({ user, url }) => {
              const resetUrl = withDefaultCallbackUrl(url, "/app/reset-password");
              const rendered = renderPasswordResetEmail({
                name: user.name,
                url: resetUrl,
                expiresInHours: PASSWORD_RESET_EXPIRES_IN_SECONDS / 3600,
              });
              try {
                await emailTransport.send({
                  to: user.email,
                  subject: rendered.subject,
                  html: rendered.html,
                  text: rendered.text,
                });
              } catch (error) {
                // Never propagate delivery errors from password reset so the endpoint cannot
                // act as an account-enumeration oracle during SMTP/provider outages.
                console.error(
                  "[ambial/auth] Password reset email delivery failed:",
                  sanitizeProviderError(error),
                );
              }
            },
          }
        : {}),
    },
    ...(emailTransport
      ? {
          emailVerification: {
            sendOnSignUp: true,
            autoSignInAfterVerification: true,
            expiresIn: EMAIL_VERIFICATION_EXPIRES_IN_SECONDS,
            sendVerificationEmail: async ({ user, url }, request) => {
              const verifyUrl = withDefaultCallbackUrl(url, "/app/verify-email?kind=verification");
              const rendered = renderEmailVerificationEmail({
                name: user.name,
                url: verifyUrl,
                expiresInHours: EMAIL_VERIFICATION_EXPIRES_IN_SECONDS / 3600,
              });
              try {
                await emailTransport.send({
                  to: user.email,
                  subject: rendered.subject,
                  html: rendered.html,
                  text: rendered.text,
                });
              } catch (error) {
                console.error(
                  "[ambial/auth] Verification email delivery failed:",
                  sanitizeProviderError(error),
                );
                // Only surface delivery errors to a verified authenticated caller on
                // /send-verification-email (for example from /app/account). Unauthenticated
                // callers always receive the standard non-enumerating 200 response.
                const pathname = request ? new URL(request.url).pathname : "";
                if (request && pathname.endsWith("/send-verification-email")) {
                  const session = await authInstance.api
                    .getSession({ headers: request.headers })
                    .catch(() => null);
                  if (session) {
                    throw new APIError("SERVICE_UNAVAILABLE", {
                      code: "EMAIL_DELIVERY_FAILED",
                      message:
                        "Could not send verification email. Check the server email configuration.",
                    });
                  }
                }
              }
            },
          },
        }
      : {}),
    user: {
      changeEmail: {
        enabled: true,
        updateEmailWithoutVerification: !emailConfigured,
        ...(emailTransport
          ? {
              sendChangeEmailConfirmation: async ({ user, newEmail, url }) => {
                const confirmUrl = withDefaultCallbackUrl(
                  url,
                  "/app/verify-email?kind=email-change",
                );
                const rendered = renderChangeEmailConfirmationEmail({
                  name: user.name,
                  currentEmail: user.email,
                  newEmail,
                  url: confirmUrl,
                  expiresInHours: EMAIL_VERIFICATION_EXPIRES_IN_SECONDS / 3600,
                });
                try {
                  await emailTransport.send({
                    to: user.email,
                    subject: rendered.subject,
                    html: rendered.html,
                    text: rendered.text,
                  });
                } catch (error) {
                  // Better Auth executes change-email confirmation via runInBackgroundOrAwait
                  // so logging a sanitised server error avoids uncaught background rejections.
                  console.error(
                    "[ambial/auth] Change-email confirmation delivery failed:",
                    sanitizeProviderError(error),
                  );
                }
              },
            }
          : {}),
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async () => {
            if (isPublicSignUpAllowed()) return;
            if (await hasAnyUser(database)) {
              throw new APIError("FORBIDDEN", {
                code: "SIGNUP_DISABLED",
                message: "New account registration is closed.",
              });
            }
          },
        },
      },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/request-password-reset": { window: 600, max: 5 },
        "/send-verification-email": { window: 600, max: 5 },
        "/change-email": { window: 600, max: 5 },
        "/reset-password": { window: 600, max: 10 },
      },
    },
  });

  return authInstance;
}

export function getAuth() {
  auth ??= createAuth();
  return auth;
}
