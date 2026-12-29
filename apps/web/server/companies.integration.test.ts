import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../scripts/migrate.mjs";
import { companyStore } from "./company-store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Company access with PostgreSQL and Better Auth", () => {
  const schema = `ambial_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const auth = betterAuth({
    database,
    basePath: "/app/api/auth",
    baseURL: "http://localhost:3000",
    secret: "synthetic-integration-test-secret-32-characters",
    emailAndPassword: { enabled: true, minPasswordLength: 12 },
    rateLimit: { enabled: true, storage: "database" },
  });
  let firstUserId: string;
  let otherUserId: string;
  let cookie: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    const response = await auth.handler(
      new Request("http://localhost:3000/app/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({
          name: "Synthetic founder",
          email: "founder@example.test",
          password: "synthetic-password-123",
        }),
      }),
    );
    expect(response.status).toBe(200);
    const signup = await response.json();
    firstUserId = signup.user.id;
    cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const other = await auth.api.signUpEmail({
      body: {
        name: "Other founder",
        email: "other@example.test",
        password: "synthetic-password-456",
      },
    });
    otherUserId = other.user.id;
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("authenticates using the issued session cookie and rejects an absent session", async () => {
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.id).toBe(firstUserId);
    expect(await auth.api.getSession({ headers: new Headers() })).toBeNull();
  });

  it("checks passwords at sign-in and invalidates a signed-out session", async () => {
    const signIn = (password: string) =>
      auth.handler(
        new Request("http://localhost:3000/app/api/auth/sign-in/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:3000" },
          body: JSON.stringify({ email: "founder@example.test", password }),
        }),
      );
    expect((await signIn("wrong-synthetic-password")).status).toBe(401);
    const response = await signIn("synthetic-password-123");
    expect(response.status).toBe(200);
    const sessionCookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const sessionHeaders = new Headers({ cookie: sessionCookie });
    expect((await auth.api.getSession({ headers: sessionHeaders }))?.user.id).toBe(firstUserId);
    await auth.api.signOut({ headers: sessionHeaders });
    expect(await auth.api.getSession({ headers: sessionHeaders })).toBeNull();
  });

  it("keeps multiple companies accessible only to their member", async () => {
    expect(await companies.listCompanies(firstUserId)).toEqual([]);
    const first = await companies.createCompany(firstUserId, "  First company  ");
    const second = await companies.createCompany(firstUserId, "Second company");
    expect(first.name).toBe("First company");
    expect(await companies.listCompanies(firstUserId)).toEqual([first, second]);
    expect(await companies.getCompany(firstUserId, first.id)).toEqual(first);
    expect(await companies.getCompany(otherUserId, first.id)).toBeNull();
    expect(await companies.listCompanies(otherUserId)).toEqual([]);
  });

  it("rolls back the company if membership creation fails", async () => {
    const before = await database.query("SELECT count(*) FROM company");
    await expect(companies.createCompany("unknown-user", "Unowned company")).rejects.toThrow();
    const after = await database.query("SELECT count(*) FROM company");
    expect(after.rows).toEqual(before.rows);
  });

  it("rejects empty and oversized company names", async () => {
    await expect(companies.createCompany(firstUserId, "   ")).rejects.toThrow();
    await expect(companies.createCompany(firstUserId, "x".repeat(121))).rejects.toThrow();
  });

  it("can apply migrations again without altering existing companies", async () => {
    const before = await companies.listCompanies(firstUserId);
    await migrate(database);
    expect(await companies.listCompanies(firstUserId)).toEqual(before);
  });
});
