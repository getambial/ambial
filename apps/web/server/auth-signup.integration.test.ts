import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../scripts/migrate.mjs";
import { createAuth, isSignUpOpen, withSignUpGate } from "./auth";
import { DEMO_EMAIL } from "./demo/seed";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const VALID_SECRET = "b".repeat(32);
const VALID_URL = "http://localhost:3000";

describe.skipIf(!databaseUrl)("Auth env vars and self-hoster signup gate", () => {
  const schema = `auth_signup_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const envBackup: Record<string, string | undefined> = {};
  const envKeys = [
    "AMBIAL_SECRET",
    "AMBIAL_URL",
    "AMBIAL_ALLOW_SIGNUP",
    "AMBIAL_DEMO_ENABLED",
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
    delete process.env.AMBIAL_DEMO_ENABLED;
    await database.query('TRUNCATE "user" CASCADE');
  });

  afterEach(() => {
    for (const key of envKeys) {
      const value = envBackup[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("requires AMBIAL_SECRET (32+ chars) and AMBIAL_URL", () => {
    process.env.AMBIAL_SECRET = "too-short";
    expect(() => createAuth(database)).toThrow(/AMBIAL_SECRET/);

    process.env.AMBIAL_SECRET = VALID_SECRET;
    delete process.env.AMBIAL_URL;
    expect(() => createAuth(database)).toThrow(/AMBIAL_URL/);
  });

  it("allows the first owner signup on an empty DB, then closes registration automatically", async () => {
    const auth = createAuth(database);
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
    const auth = createAuth(database);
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

  it("still permits seeding the demo user when AMBIAL_DEMO_ENABLED=true", async () => {
    process.env.AMBIAL_DEMO_ENABLED = "true";
    const auth = createAuth(database);

    await auth.api.signUpEmail({
      body: {
        email: "owner@example.test",
        password: "correct-horse-battery-staple",
        name: "Owner",
      },
    });
    expect(await isSignUpOpen(database)).toBe(false);

    const demo = await auth.api.signUpEmail({
      body: {
        email: DEMO_EMAIL,
        password: "correct-horse-battery-staple",
        name: "Alex Demo",
      },
    });
    expect(demo.user.email).toBe(DEMO_EMAIL);

    await expect(
      auth.api.signUpEmail({
        body: {
          email: "stranger@example.test",
          password: "correct-horse-battery-staple",
          name: "Stranger",
        },
      }),
    ).rejects.toThrow(/registration is closed/i);
  });

  it("keeps signup open for multiple users when AMBIAL_ALLOW_SIGNUP=true", async () => {
    process.env.AMBIAL_ALLOW_SIGNUP = "true";
    const auth = createAuth(database);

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
});
