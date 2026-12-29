import { randomUUID } from "node:crypto";
import { unzipSync } from "fflate";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { directorLoanStore } from "../director-loans/store";
import { accountantPackStore } from "../export/accountant-pack";
import { expenseStore } from "../expenses/store";
import { reportingStore } from "../reporting/store";
import {
  DEMO_COMPANY_NAME,
  DEMO_EMAIL,
  demoPassword,
  ensureDemoWorkspace,
  seedDemoCompany,
} from "./seed";

vi.mock("server-only", () => ({}));

const connectionString = process.env.AMBIAL_TEST_DATABASE_URL;
const maybeDescribe = connectionString ? describe : describe.skip;

describe("demoPassword", () => {
  it("requires a 32+ character BETTER_AUTH_SECRET and returns deterministic high-entropy output", () => {
    const previous = process.env.BETTER_AUTH_SECRET;
    try {
      process.env.BETTER_AUTH_SECRET = "short";
      expect(() => demoPassword()).toThrow(/32 characters/);
      process.env.BETTER_AUTH_SECRET = "a".repeat(32);
      const first = demoPassword();
      expect(first).toHaveLength(64);
      expect(demoPassword()).toBe(first);
    } finally {
      if (previous === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = previous;
    }
  });
});

maybeDescribe("Demo workspace seeder", () => {
  const schema = `test_demo_${randomUUID().replace(/-/g, "")}`;
  const admin = new Pool({ connectionString });
  const database = new Pool({ connectionString, options: `-c search_path=${schema}` });
  const demoUserId = `demo-${randomUUID()}`;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Alex Demo', $2, true)`,
      [demoUserId, DEMO_EMAIL],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("seeds a reconciled UK Ltd company idempotently and resists re-seeding after company rename", async () => {
    const today = "2026-04-20";
    const from = "2026-04-01";
    const reconciledAsOf = "2026-04-16";

    const companyId = await seedDemoCompany(database, demoUserId, today);
    // Pin unmatched receipt timestamp inside the deterministic period so the test never flakes at UTC midnight.
    await database.query(
      `UPDATE receipt SET uploaded_at = '2026-04-15T12:00:00Z' WHERE company_id = $1 AND transaction_id IS NULL`,
      [companyId],
    );

    // Calling again returns the exact same company without duplicating records
    expect(await seedDemoCompany(database, demoUserId, today)).toBe(companyId);

    // Renaming the demo company must not trigger a duplicate re-seed via ensureDemoWorkspace
    await database.query("UPDATE company SET name = 'Renamed By Visitor Ltd' WHERE id = $1", [
      companyId,
    ]);
    const signUp = vi.fn();
    const ensured = await ensureDemoWorkspace(database, signUp);
    expect(ensured).toEqual({ userId: demoUserId, companyId });
    expect(signUp).not.toHaveBeenCalled();

    // Restore name for filename check below
    await database.query("UPDATE company SET name = $2 WHERE id = $1", [
      companyId,
      DEMO_COMPANY_NAME,
    ]);

    const pending = await expenseStore(database).countPendingReview(demoUserId, companyId);
    expect(pending).toBe(2);

    const pnl = await reportingStore(database, async () => []).loadProfitAndLoss(
      demoUserId,
      companyId,
      { from, to: today },
    );
    // Income: INV-0001 (2400) + INV-0002 (1800) + Stripe net sales (1465) = 5665.00
    expect(pnl.performance[0]?.income).toEqual({ currency: "GBP", minorUnits: "566500" });
    // Expenses: Linear (48) + Hetzner (62.50) + Stripe fees (23.50) + Trainline personal (39) - Linear refund (12) = 161.00
    expect(pnl.performance[0]?.expenses).toEqual({ currency: "GBP", minorUnits: "16100" });

    // As at reconciledAsOf (before the 2 unreviewed transactions), Balance Sheet is completely reconciled
    const sheet = await balanceSheetStore(database, async () => []).loadBalanceSheet(
      demoUserId,
      companyId,
      reconciledAsOf,
    );
    expect(sheet.issues).toEqual([]);
    expect(sheet.currencies).toEqual(["GBP"]);
    expect(sheet.lines.length).toBeGreaterThan(0);

    // Director loans: 1000 lent + 39 personal - 400 repaid = 639.00 still owed
    const loans = await directorLoanStore(database).loadDirectorLoanReport(
      demoUserId,
      companyId,
      today,
    );
    expect(loans.totals[0]?.owed).toEqual({ currency: "GBP", minorUnits: "63900" });

    // Accountant export ZIP succeeds cleanly and includes both linked and unmatched receipts
    const pack = await accountantPackStore(database, async () => []).exportAccountantPack(
      demoUserId,
      companyId,
      { from, to: today },
    );
    expect(pack.fileName).toContain(DEMO_COMPANY_NAME.toLowerCase().replace(/\s+/g, "-"));
    const entries = Object.keys(unzipSync(pack.bytes));
    expect(entries.some((name) => name.startsWith("receipts/"))).toBe(true);
    expect(entries.some((name) => name.startsWith("receipts/unmatched/"))).toBe(true);
  });
});
