import "server-only";

import { betterAuth } from "better-auth";
import { allowedOrigins } from "./auth-origins";
import { getDatabase } from "./database";

let auth: ReturnType<typeof createAuth> | undefined;

export function isSignUpDisabled(): boolean {
  return process.env.AMBIAL_DISABLE_SIGNUP === "true";
}

function createAuth() {
  if (!process.env.BETTER_AUTH_SECRET || process.env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters.");
  }
  if (!process.env.BETTER_AUTH_URL) throw new Error("BETTER_AUTH_URL is required.");
  const baseURL = process.env.BETTER_AUTH_URL;
  return betterAuth({
    appName: "Ambial",
    basePath: "/app/api/auth",
    baseURL,
    trustedOrigins: allowedOrigins(
      baseURL,
      process.env.NODE_ENV,
      process.env.AMBIAL_TRUSTED_ORIGINS,
    ),
    secret: process.env.BETTER_AUTH_SECRET,
    database: getDatabase(),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      disableSignUp: isSignUpDisabled(),
    },
    rateLimit: { enabled: true, storage: "database" },
  });
}

export function getAuth() {
  auth ??= createAuth();
  return auth;
}
