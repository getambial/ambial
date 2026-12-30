import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { openingBalanceStore } from "../opening-balances/store";
import { periodLockStore } from "../period-locks/store";
import { stripePayoutStore } from "../stripe-payouts/store";
import { bankTreatmentStore } from "../treatments/store";
import { ingestBankTransactions } from "./ingest";
import { bankSyncStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbLtd = { countryCode: "GB", businessType: "limited-company" } as const;
const ENCRYPTION_SECRET = "integration-test-bank-sync-secret-key-0123456789";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe.skipIf(!databaseUrl)("Multi-connector bank sync engine end-to-end", () => {
  const schema = `bank_sync_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const companies = companyStore(database);
  const settings = categoryStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const treatments = bankTreatmentStore(database);
  const openings = openingBalanceStore(database);
  const balanceSheets = balanceSheetStore(database);
  const locks = periodLockStore(database);
  const stripePayouts = stripePayoutStore(database);

  const user = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Founder", "sync-owner@example.test", outsider, "Outsider", "sync-other@example.test"],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("encrypts Starling credentials, syncs into Balance Sheet + Cash Valuation + Wallets, respects lock dates and preserves history on disconnect", async () => {
    const company = await companies.createCompany(user, "Sync Studio Ltd", gbLtd);
    const cats = (await settings.loadCategories(user, company.id)).items.filter((c) => !c.archived);
    const cat = cats[0];
    if (!cat) throw new Error("Expected default category");

    let feedItems: Record<string, unknown>[] = [
      {
        feedItemUid: "st-mar-exp",
        amount: { currency: "GBP", minorUnits: 4200 },
        direction: "OUT",
        status: "SETTLED",
        settlementTime: "2026-03-15T10:00:00.000Z",
        counterPartyName: "Linear Software",
        reference: "SUB-1",
      },
      {
        feedItemUid: "st-mar-in",
        amount: { currency: "GBP", minorUnits: 120000 },
        direction: "IN",
        status: "SETTLED",
        settlementTime: "2026-03-18T14:00:00.000Z",
        counterPartyName: "Client Co Ltd",
        reference: "INV-001",
      },
    ];

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            {
              accountUid: "acc-1",
              defaultCategory: "cat-1",
              currency: "GBP",
              name: "Starling Main GBP",
            },
          ],
        });
      }
      if (url.endsWith("/balance")) {
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 115800 } });
      }
      if (url.includes("/transactions-between")) {
        return jsonResponse({ feedItems });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const sync = bankSyncStore(database, {
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => new Date("2026-04-10T12:00:00.000Z"),
    });

    // Outsider cannot connect or trigger outbound fetch; NaN initialSyncDays is rejected
    await expect(
      sync.connectTokenFeed(outsider, company.id, {
        connectorId: "starling",
        token: "starling-secret-token-xyz",
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(fetcher).not.toHaveBeenCalled();

    await expect(
      sync.connectTokenFeed(user, company.id, {
        connectorId: "starling",
        token: "starling-secret-token-xyz",
        initialSyncDays: Number.NaN,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Connect + initial sync
    const { connection, initialSync } = await sync.connectTokenFeed(user, company.id, {
      connectorId: "starling",
      token: "starling-secret-token-xyz",
      initialSyncDays: 60,
    });
    expect(initialSync).toMatchObject({
      status: "succeeded",
      importedCount: 2,
      duplicateCount: 0,
      skippedLockedCount: 0,
    });
    expect(connection.status).toBe("active");

    // Raw token must never be stored in plaintext in PostgreSQL
    const stored = await database.query<{ credentials_encrypted: string }>(
      "SELECT credentials_encrypted FROM bank_connection WHERE id = $1",
      [connection.id],
    );
    expect(stored.rows[0]?.credentials_encrypted).not.toContain("starling-secret-token-xyz");

    // Synced Starling transactions integrate cleanly with expenses, treatments, listWallets, Balance Sheet & Cash Valuation!
    const txs = await statements.listTransactions(user, company.id);
    const expRow = txs.find((r) => r.transactionId === "st-mar-exp");
    const inRow = txs.find((r) => r.transactionId === "st-mar-in");
    expect(expRow?.provider).toBe("starling");
    expect(expRow?.expenseAmount).toEqual({ currency: "GBP", minorUnits: "4200" });
    expect(inRow?.paymentEligible).toBe(true);
    if (!expRow || !inRow) throw new Error("Missing synced Starling rows");

    await expenses.recordExpense(user, company.id, {
      transactionId: expRow.id,
      evidenceHash: expRow.evidenceHash,
      category: cat.id,
      categoryName: cat.name,
      expenseDescription: "Linear subscription",
    });
    await treatments.recordTreatment(user, company.id, {
      approvalId: randomUUID(),
      transactionId: inRow.id,
      evidenceHash: inRow.evidenceHash,
      kind: "other-income",
      note: "Advisory receipt",
    });
    await openings.saveOpeningBalance(user, company.id, {
      accountKind: "wallet",
      provider: "starling",
      account: "Starling Main GBP",
      currency: "GBP",
      amount: "0.00",
      asOfDate: "2026-03-01",
    });

    // Wallets list displays live cleared balance from Starling feed
    const wallets = await statements.listWallets(user, company.id);
    expect(wallets[0]).toMatchObject({
      provider: "starling",
      account: "Starling Main GBP",
      latestBalance: { currency: "GBP", minorUnits: "115800" },
    });

    // Balance Sheet produces complete balanced lines (zero "unsupported" or "statement-gap") + Cash Valuation!
    const bs = await balanceSheets.loadBalanceSheet(user, company.id, "2026-04-10");
    expect(bs.issues).toEqual([]);
    expect(bs.lines.length).toBeGreaterThan(0);
    expect(bs.cashValuation).toMatchObject({
      currency: "GBP",
      missingCount: 0,
      total: { currency: "GBP", minorUnits: "115800" },
    });

    // Re-syncing identical window is idempotent
    const secondSync = await sync.syncConnection(user, company.id, connection.id);
    expect(secondSync).toMatchObject({
      status: "succeeded",
      importedCount: 0,
      duplicateCount: 2,
      skippedLockedCount: 0,
    });

    // Lock books up to 2026-03-31: new March row is skipped safely while open April row imports
    await locks.updateLockDate(user, company.id, { lockDate: "2026-03-31" });
    feedItems = [
      ...feedItems,
      {
        feedItemUid: "st-mar-late",
        amount: { currency: "GBP", minorUnits: 900 },
        direction: "OUT",
        status: "SETTLED",
        settlementTime: "2026-03-29T09:00:00.000Z",
        counterPartyName: "Late Settled Merchant",
      },
      {
        feedItemUid: "st-apr-open",
        amount: { currency: "GBP", minorUnits: 2500 },
        direction: "OUT",
        status: "SETTLED",
        settlementTime: "2026-04-05T11:00:00.000Z",
        counterPartyName: "Cloud Host April",
      },
    ];

    const lockedSync = await sync.syncConnection(user, company.id, connection.id);
    expect(lockedSync).toMatchObject({
      status: "partial",
      importedCount: 1,
      duplicateCount: 2,
      skippedLockedCount: 1,
    });

    const txsAfter = await statements.listTransactions(user, company.id);
    expect(txsAfter.some((r) => r.transactionId === "st-apr-open")).toBe(true);
    expect(txsAfter.some((r) => r.transactionId === "st-mar-late")).toBe(false);

    // Pausing account skips syncing new rows
    const accountId = connection.accounts[0]?.id;
    if (!accountId) throw new Error("Expected account");
    await sync.toggleAccountSync(user, company.id, connection.id, accountId, false);
    feedItems.push({
      feedItemUid: "st-apr-paused",
      amount: { currency: "GBP", minorUnits: 500 },
      direction: "OUT",
      status: "SETTLED",
      settlementTime: "2026-04-08T11:00:00.000Z",
      counterPartyName: "Paused Row",
    });
    const pausedSync = await sync.syncConnection(user, company.id, connection.id);
    expect(pausedSync.importedCount).toBe(0);

    // Disconnecting removes credentials while keeping imported ledger rows intact
    await sync.disconnectConnection(user, company.id, connection.id);
    expect(await sync.listConnections(user, company.id)).toEqual([]);
    expect((await statements.listTransactions(user, company.id)).length).toBe(3);
  });

  it("syncs Stripe payouts cleanly with CSV batch_hash interop, respects account pause, rotates revoked tokens, sanitizes unexpected errors and runs scheduler singleflight", async () => {
    const company = await companies.createCompany(user, "Stripe Sync Ltd", gbLtd);
    let mode: "ok" | "revoked" | "boom" | "503" = "ok";

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      if (mode === "revoked") return jsonResponse({ error: { message: "Revoked" } }, 401);
      if (mode === "503") return jsonResponse({ error: { message: "Upstream down" } }, 503);
      if (mode === "boom") throw new Error("SENSITIVE_INTERNAL_PROXY_URL=https://secret@internal");
      const url = String(input);
      if (url.endsWith("/balance")) {
        return jsonResponse({ available: [{ currency: "gbp", amount: 12000 }] });
      }
      if (url.includes("/payouts?")) {
        return jsonResponse({
          data: [
            {
              id: "po_sync_100",
              amount: 9830,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-05T00:00:00Z") / 1000),
              status: "paid",
            },
          ],
          has_more: false,
        });
      }
      return jsonResponse({
        data: [
          {
            id: "txn_sync_1",
            amount: 10000,
            fee: 170,
            net: 9830,
            currency: "gbp",
            created: Math.floor(Date.parse("2026-04-03T10:00:00Z") / 1000),
            reporting_category: "CHARGE",
            description: "Pro subscription",
          },
        ],
        has_more: false,
      });
    });

    let currentTime = new Date("2026-04-10T10:00:00.000Z");
    const sync = bankSyncStore(database, {
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => currentTime,
    });

    const { connection, initialSync } = await sync.connectTokenFeed(user, company.id, {
      connectorId: "stripe",
      token: "rk_live_synthetic_key_123",
    });
    expect(initialSync).toMatchObject({ status: "succeeded", importedCount: 1, duplicateCount: 0 });

    const batches = await stripePayouts.listPayoutBatches(user, company.id);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.payoutId).toBe("po_sync_100");

    // Importing the identical Stripe CSV afterwards must recognise it as a duplicate (exact batch_hash parity!)
    const csvHeaders =
      "automatic_payout_id,automatic_payout_effective_at,balance_transaction_id,created,reporting_category,currency,gross,fee,net,description";
    const matchingCsv = [
      csvHeaders,
      "po_sync_100,2026-04-05 00:00:00,txn_sync_1,2026-04-03 10:00:00,charge,gbp,100.00,1.70,98.30,Pro subscription",
    ].join("\r\n");
    const csvPrev = await stripePayouts.previewPayouts(user, company.id, matchingCsv);
    expect(csvPrev.duplicateCount).toBe(1);
    expect(csvPrev.newCount).toBe(0);

    // Advance clock past next_sync_at (60 min) and fire two concurrent scheduler passes -> SKIP LOCKED singleflight!
    currentTime = new Date("2026-04-10T11:30:00.000Z");
    const [passA, passB] = await Promise.all([
      sync.syncDueConnections(),
      sync.syncDueConnections(),
    ]);
    expect(passA.processed + passB.processed).toBe(1);
    expect(passA.failed + passB.failed).toBe(0);

    // Unexpected non-BankSyncError must NEVER leak raw message into DB or UI
    mode = "boom";
    const boomRun = await sync.syncConnection(user, company.id, connection.id);
    expect(boomRun.status).toBe("failed");
    expect(boomRun.errorMessage).toBe("Bank sync failed unexpectedly.");
    expect(boomRun.errorMessage).not.toContain("SENSITIVE_INTERNAL_PROXY_URL");

    // Revoking key marks connection needs-reauth; rotating token restores active status & preserves history
    mode = "revoked";
    const revokedRun = await sync.syncConnection(user, company.id, connection.id);
    expect(revokedRun.status).toBe("failed");
    expect((await sync.listConnections(user, company.id))[0]?.status).toBe("needs-reauth");

    mode = "ok";
    const rotated = await sync.reconnectTokenFeed(
      user,
      company.id,
      connection.id,
      "rk_live_rotated_key_456",
    );
    expect(rotated.connection.status).toBe("active");
    expect(rotated.sync.status).toBe("succeeded");
    expect(rotated.connection.recentRuns.length).toBeGreaterThanOrEqual(4);

    // 5 consecutive transient 503 failures transition connection to 'error' and halt auto-sync
    mode = "503";
    for (let i = 0; i < 5; i++) {
      await sync.syncConnection(user, company.id, connection.id);
    }
    const [errored] = await sync.listConnections(user, company.id);
    expect(errored?.status).toBe("error");
    expect(errored?.consecutiveFailures).toBe(5);
    expect(errored?.nextSyncAt).toBeNull();
  });

  it("keeps cursor_date null on empty initial sync, orders ingested row_number newest-first, and pauses scheduled feeds if creator leaves company", async () => {
    const company = await companies.createCompany(user, "Edge Sync Ltd", gbLtd);
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            {
              accountUid: "acc-empty",
              defaultCategory: "cat-empty",
              currency: "GBP",
              name: "Starling Empty",
            },
          ],
        });
      }
      if (url.endsWith("/balance")) {
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 0 } });
      }
      return jsonResponse({ feedItems: [] });
    });

    let currentTime = new Date("2026-04-10T10:00:00.000Z");
    const sync = bankSyncStore(database, {
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => currentTime,
    });

    const { connection } = await sync.connectTokenFeed(user, company.id, {
      connectorId: "starling",
      token: "pat-empty",
    });
    expect(connection.accounts[0]?.cursorDate).toBeNull();

    // Verify newest-first row_number ordering on direct balance-bearing ingest
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [company.id]);
      await ingestBankTransactions(client, {
        companyId: company.id,
        actorUserId: user,
        provider: "starling",
        accountName: "Starling Empty",
        currency: "GBP",
        syncBatchKey: "sync:test:order",
        transactions: [
          {
            externalId: "tx-a-older",
            completedDate: "2026-04-05",
            amount: { currency: "GBP", minorUnits: 1000n },
            description: "First",
            reference: "",
            balanceAfter: { currency: "GBP", minorUnits: 1000n },
          },
          {
            externalId: "tx-b-newer",
            completedDate: "2026-04-05",
            amount: { currency: "GBP", minorUnits: 500n },
            description: "Second",
            reference: "",
            balanceAfter: { currency: "GBP", minorUnits: 1500n },
          },
        ],
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const ordered = await database.query<{ source_id: string; row_number: number }>(
      "SELECT source_id, row_number FROM statement_transaction WHERE company_id = $1 ORDER BY completed_date, row_number DESC, id",
      [company.id],
    );
    expect(ordered.rows.map((r) => r.source_id)).toEqual(["tx-a-older", "tx-b-newer"]);

    // If creator membership is removed, scheduled pass marks the connection needs-reauth cleanly
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      company.id,
      user,
    ]);
    currentTime = new Date("2026-04-10T12:00:00.000Z");
    await sync.syncDueConnections();
    const afterRemoved = await database.query<{ status: string; next_sync_at: Date | null }>(
      "SELECT status, next_sync_at FROM bank_connection WHERE id = $1",
      [connection.id],
    );
    expect(afterRemoved.rows[0]).toEqual({ status: "needs-reauth", next_sync_at: null });
  });
});
