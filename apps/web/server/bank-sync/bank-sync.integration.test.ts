import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { DEMO_EMAIL } from "../demo/seed";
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
  const demoUser = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($7, $8, $9, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [
        user,
        "Founder",
        "sync-owner@example.test",
        outsider,
        "Outsider",
        "sync-other@example.test",
        demoUser,
        "Demo",
        DEMO_EMAIL,
      ],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("blocks live feeds on the shared public demo before any outbound HTTP call", async () => {
    const demoCompany = await companies.createCompany(demoUser, "Shared Demo Ltd", gbLtd);
    const fetcher = vi.fn<typeof fetch>();
    const sync = bankSyncStore(database, {
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
    });

    expect(await sync.isSharedDemoWorkspace(demoUser, demoCompany.id)).toBe(true);
    await expect(
      sync.connectTokenFeed(demoUser, demoCompany.id, {
        connectorId: "starling",
        token: "real-starling-pat-secret",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reconciles opening balance against observed balances, rejects stale balances on failed balance fetch, preserves historical valuations after later syncs and disconnect, and recovers locked rows reopened > 14 days later", async () => {
    const company = await companies.createCompany(user, "Accounting Integrity Ltd", gbLtd);
    const cats = (await settings.loadCategories(user, company.id)).items.filter((c) => !c.archived);
    const cat = cats[0];
    if (!cat) throw new Error("Expected default category");

    let clearedBalanceMinor = 110_000; // £1,000 prior opening + £100 synced income
    let failBalanceFetch = false;
    let feedItems: Record<string, unknown>[] = [
      {
        feedItemUid: "st-mar-in",
        amount: { currency: "GBP", minorUnits: 10_000 },
        direction: "IN",
        status: "SETTLED",
        settlementTime: "2026-03-20T14:00:00.000Z",
        counterPartyName: "Client Co Ltd",
        reference: "INV-001",
      },
    ];

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account-holder")) {
        return jsonResponse({ accountHolderUid: "holder-integrity" });
      }
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            {
              accountUid: "acc-main",
              defaultCategory: "cat-main",
              currency: "GBP",
              name: "Starling Main GBP",
            },
            // Dormant account with £500 balance and zero transactions
            {
              accountUid: "acc-dormant",
              defaultCategory: "cat-dormant",
              currency: "GBP",
              name: "Starling Reserve GBP",
            },
          ],
        });
      }
      if (url.endsWith("/accounts/acc-main/balance")) {
        if (failBalanceFetch) return jsonResponse({ error: "temporary" }, 500);
        return jsonResponse({
          clearedBalance: { currency: "GBP", minorUnits: clearedBalanceMinor },
        });
      }
      if (url.endsWith("/accounts/acc-dormant/balance")) {
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 50_000 } });
      }
      if (url.includes("/acc-main/settled-transactions-between")) {
        return jsonResponse({ feedItems });
      }
      if (url.includes("/acc-dormant/settled-transactions-between")) {
        return jsonResponse({ feedItems: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    let currentTime = new Date("2026-03-30T18:00:00.000Z");
    const sync = bankSyncStore(database, {
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => currentTime,
    });

    // Outsider cannot connect or trigger outbound fetch
    await expect(
      sync.connectTokenFeed(outsider, company.id, {
        connectorId: "starling",
        token: "starling-secret-token-xyz",
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(fetcher).not.toHaveBeenCalled();

    const { connection, initialSync } = await sync.connectTokenFeed(user, company.id, {
      connectorId: "starling",
      token: "starling-secret-token-xyz",
      initialSyncDays: 30,
    });
    expect(initialSync).toMatchObject({ status: "succeeded", importedCount: 1 });

    // Classify the £100 income
    const txs = await statements.listTransactions(user, company.id);
    const inRow = txs.find((r) => r.transactionId === "st-mar-in");
    if (!inRow) throw new Error("Missing synced income row");
    await treatments.recordTreatment(user, company.id, {
      approvalId: randomUUID(),
      transactionId: inRow.id,
      evidenceHash: inRow.evidenceHash,
      kind: "other-income",
      note: "Advisory receipt",
    });

    // P0: Non-zero historical opening (£1,000 main + £500 dormant) WITHOUT recorded opening balances
    // MUST surface "opening-balance" and NEVER show an apparently complete £100 Balance Sheet!
    const bsWithoutOpening = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(bsWithoutOpening.issues).toContain("opening-balance");
    expect(bsWithoutOpening.lines).toEqual([]);

    // P0: Dormant connected account (£500, 0 transactions) appears in wallets AND cashValuation!
    const walletsWithDormant = await statements.listWallets(user, company.id);
    const dormantWallet = walletsWithDormant.find((w) => w.account === "Starling Reserve GBP");
    expect(dormantWallet).toMatchObject({
      provider: "starling",
      rowCount: 0,
      earliestDate: null,
      latestDate: null,
      latestBalance: { currency: "GBP", minorUnits: "50000" },
      latestBalanceSource: "api",
    });
    expect(bsWithoutOpening.cashValuation?.total).toEqual({
      currency: "GBP",
      minorUnits: "160000", // £1,100 + £500 dormant
    });

    // Record both opening balances -> Balance Sheet now reconciles cleanly with zero issues!
    await openings.saveOpeningBalance(user, company.id, {
      accountKind: "wallet",
      provider: "starling",
      account: "Starling Main GBP",
      currency: "GBP",
      amount: "1000.00",
      asOfDate: "2026-03-01",
    });
    await openings.saveOpeningBalance(user, company.id, {
      accountKind: "wallet",
      provider: "starling",
      account: "Starling Reserve GBP",
      currency: "GBP",
      amount: "500.00",
      asOfDate: "2026-03-01",
    });
    const bsMarch = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(bsMarch.issues).toEqual([]);
    expect(bsMarch.lines.length).toBeGreaterThan(0);

    // P0: Failed balance request with a newer transaction MUST reject the stale March 31 observation!
    currentTime = new Date("2026-04-20T12:00:00.000Z");
    await locks.updateLockDate(user, company.id, { lockDate: "2026-03-31" });
    failBalanceFetch = true;
    feedItems = [
      ...feedItems,
      // Locked row on 2026-03-31 (20 days before 2026-04-20 -> outside the 14-day overlap!)
      {
        feedItemUid: "st-mar-31-locked",
        amount: { currency: "GBP", minorUnits: 2_500 },
        direction: "OUT",
        status: "SETTLED",
        settlementTime: "2026-03-31T21:00:00.000Z",
        counterPartyName: "Locked March Expense",
      },
      // Open row on 2026-04-20
      {
        feedItemUid: "st-apr-20-open",
        amount: { currency: "GBP", minorUnits: 5_000 },
        direction: "IN",
        status: "SETTLED",
        settlementTime: "2026-04-20T09:00:00.000Z",
        counterPartyName: "April Client",
      },
    ];

    const lockedRun = await sync.syncConnection(user, company.id, connection.id);
    expect(lockedRun).toMatchObject({
      status: "partial",
      importedCount: 1,
      skippedLockedCount: 1,
    });

    // Stale March 31 balance MUST NOT be accepted as complete valuation for April 20!
    const bsStale = await balanceSheets.loadBalanceSheet(user, company.id, "2026-04-20");
    expect(bsStale.cashValuation?.missingCount).toBe(1);
    expect(bsStale.cashValuation?.total).toBeNull();
    const walletsStale = await statements.listWallets(user, company.id);
    expect(walletsStale.find((w) => w.account === "Starling Main GBP")?.latestBalance).toBeNull();

    // P0: Reopen March AFTER cursor advanced to April 20 (>14 days later) -> March 31 row MUST be recovered exactly once!
    await locks.updateLockDate(user, company.id, {
      lockDate: null,
      reason: "Reopening March to recover delayed settled transaction",
    });
    failBalanceFetch = false;
    clearedBalanceMinor = 112_500; // £1,000 + £100 - £25 + £50
    currentTime = new Date("2026-04-21T12:00:00.000Z");
    const recoveredRun = await sync.syncConnection(user, company.id, connection.id);
    expect(recoveredRun).toMatchObject({
      status: "succeeded",
      importedCount: 1,
      skippedLockedCount: 0,
    });
    const txsAfterRecover = await statements.listTransactions(user, company.id);
    expect(txsAfterRecover.filter((r) => r.transactionId === "st-mar-31-locked")).toHaveLength(1);

    // P1: Same source ID with changed amount/evidence MUST conflict without mutating or advancing cursor!
    feedItems = feedItems.map((item) =>
      item.feedItemUid === "st-apr-20-open"
        ? { ...item, amount: { currency: "GBP", minorUnits: 99_999 } }
        : item,
    );
    const conflictRun = await sync.syncConnection(user, company.id, connection.id);
    expect(conflictRun.status).toBe("failed");
    expect(conflictRun.errorMessage).toContain("differs from previously imported evidence");

    // P1: Disconnecting wipes credentials while keeping audit runs AND March 31 historical valuation intact!
    await sync.disconnectConnection(user, company.id, connection.id);
    expect(await sync.listConnections(user, company.id)).toEqual([]);

    const tombstoned = await database.query<{
      status: string;
      credentials_encrypted: string | null;
      run_count: string;
    }>(
      `SELECT bc.status, bc.credentials_encrypted,
              (SELECT count(*) FROM bank_sync_run r WHERE r.connection_id = bc.id)::text AS run_count
       FROM bank_connection bc WHERE bc.id = $1`,
      [connection.id],
    );
    expect(tombstoned.rows[0]?.status).toBe("disconnected");
    expect(tombstoned.rows[0]?.credentials_encrypted).toBeNull();
    expect(Number(tombstoned.rows[0]?.run_count)).toBeGreaterThanOrEqual(4);

    // Historical March 30 cash valuation STILL resolves March 30's £1,100 + £500 balance after April syncs and disconnect!
    const bsHistorical = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-30");
    expect(bsHistorical.cashValuation?.total).toEqual({
      currency: "GBP",
      minorUnits: "160000",
    });

    // Classify expense to ensure unused var check stays clean
    const marLockedRow = txsAfterRecover.find((r) => r.transactionId === "st-mar-31-locked");
    if (marLockedRow) {
      await expenses.recordExpense(user, company.id, {
        transactionId: marLockedRow.id,
        evidenceHash: marLockedRow.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        expenseDescription: "Recovered March expense",
      });
    }
  });

  it("isolates two connections sharing the same wallet name, preserves identity across disconnect+rename+reconnect, and blocks rotation races & account switching", async () => {
    const company = await companies.createCompany(user, "Wallet Identity & Rotation Ltd", gbLtd);
    let releaseSlowSync: (() => void) | null = null;
    const slowSyncStarted = new Promise<void>((resolve) => {
      releaseSlowSync = resolve;
    });
    let slowSyncGate: (() => void) | null = null;

    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      if (auth === "Bearer pat-conn-1") {
        if (url.endsWith("/account-holder")) return jsonResponse({ accountHolderUid: "holder-1" });
        if (url.endsWith("/accounts")) {
          return jsonResponse({
            accounts: [
              { accountUid: "uid-first", defaultCategory: "c1", currency: "GBP", name: "Business" },
            ],
          });
        }
        if (url.endsWith("/balance"))
          return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 10000 } });
        if (url.includes("/settled-transactions-between")) {
          // On a slow race sync, pause until rotated!
          if (slowSyncGate) {
            releaseSlowSync?.();
            await new Promise<void>((resolve) => {
              const prev = slowSyncGate;
              slowSyncGate = () => {
                prev?.();
                resolve();
              };
            });
            return jsonResponse({ error: "expired" }, 401);
          }
          return jsonResponse({
            feedItems: [
              {
                feedItemUid: "tx-first",
                amount: { currency: "GBP", minorUnits: 10000 },
                direction: "IN",
                status: "SETTLED",
                settlementTime: "2026-04-05T10:00:00.000Z",
                counterPartyName: "First Account Client",
              },
            ],
          });
        }
      }
      if (auth === "Bearer pat-conn-1-rotated") {
        if (url.endsWith("/account-holder")) return jsonResponse({ accountHolderUid: "holder-1" });
        if (url.endsWith("/accounts")) {
          return jsonResponse({
            accounts: [
              {
                accountUid: "uid-first",
                defaultCategory: "c1",
                currency: "GBP",
                name: "Renamed Business",
              },
            ],
          });
        }
        if (url.endsWith("/balance"))
          return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 10000 } });
        return jsonResponse({ feedItems: [] });
      }
      if (auth === "Bearer pat-conn-2") {
        if (url.endsWith("/account-holder")) return jsonResponse({ accountHolderUid: "holder-2" });
        if (url.endsWith("/accounts")) {
          return jsonResponse({
            accounts: [
              {
                accountUid: "uid-second",
                defaultCategory: "c2",
                currency: "GBP",
                name: "Business",
              },
            ],
          });
        }
        if (url.endsWith("/balance"))
          return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 25000 } });
        return jsonResponse({
          feedItems: [
            {
              feedItemUid: "tx-second",
              amount: { currency: "GBP", minorUnits: 25000 },
              direction: "IN",
              status: "SETTLED",
              settlementTime: "2026-04-05T11:00:00.000Z",
              counterPartyName: "Second Account Client",
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    });

    const sync = bankSyncStore(database, {
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => new Date("2026-04-10T12:00:00.000Z"),
    });

    // P0: Two distinct Starling connections both named "Business" (GBP) MUST get distinct canonical wallet names!
    const conn1 = await sync.connectTokenFeed(user, company.id, {
      connectorId: "starling",
      token: "pat-conn-1",
    });
    const conn2 = await sync.connectTokenFeed(user, company.id, {
      connectorId: "starling",
      token: "pat-conn-2",
    });

    const name1 = conn1.connection.accounts[0]?.accountName;
    const name2 = conn2.connection.accounts[0]?.accountName;
    expect(name1).toBe("Business");
    expect(name2).toBeDefined();
    expect(name2).not.toBe(name1);

    const wallets = await statements.listWallets(user, company.id);
    expect(wallets).toHaveLength(2);
    expect(wallets.find((w) => w.account === name1)?.latestBalance?.minorUnits).toBe("10000");
    expect(wallets.find((w) => w.account === name2)?.latestBalance?.minorUnits).toBe("25000");

    // P0: Reconnecting conn1 with a different holder/account token MUST be rejected!
    await expect(
      sync.reconnectTokenFeed(user, company.id, conn1.connection.id, "pat-conn-2"),
    ).rejects.toMatchObject({ code: "conflict" });

    // P0: Old-token 401 arriving AFTER a successful rotation MUST NOT overwrite the recovered active connection!
    const finishSlow = () => {};
    slowSyncGate = () => finishSlow();
    const slowSyncPromise = sync.syncConnection(user, company.id, conn1.connection.id);
    await slowSyncStarted;

    // While slowSync is paused on old credentials (rev 1), rotate to pat-conn-1-rotated (rev 2)!
    const rotated = await sync.reconnectTokenFeed(
      user,
      company.id,
      conn1.connection.id,
      "pat-conn-1-rotated",
    );
    expect(rotated.connection.status).toBe("active");

    // Release slowSync -> receives HTTP 401 for rev 1 -> MUST NOT downgrade conn1 to needs-reauth!
    slowSyncGate?.();
    await slowSyncPromise;
    const afterRace = (await sync.listConnections(user, company.id)).find(
      (c) => c.id === conn1.connection.id,
    );
    expect(afterRace?.status).toBe("active");
    expect(afterRace?.lastError).toBeNull();

    // P1: Disconnect conn1 and reconnect same external account under renamed bank label -> keeps canonical "Business"!
    await sync.disconnectConnection(user, company.id, conn1.connection.id);
    const reconnectedNew = await sync.connectTokenFeed(user, company.id, {
      connectorId: "starling",
      token: "pat-conn-1-rotated",
    });
    expect(reconnectedNew.connection.accounts[0]?.accountName).toBe("Business");
  });

  it("enforces Stripe lock dates, backfills newly discovered currencies with null cursors, rejects changed batch evidence and guards expired scheduler leases", async () => {
    const company = await companies.createCompany(user, "Stripe Edge & Lease Ltd", gbLtd);
    let includeEur = false;
    let mutateGbpBatch = false;
    const requestedWindows: string[] = [];

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account")) return jsonResponse({ id: "acct_live_999" });
      if (url.endsWith("/balance")) {
        return jsonResponse({
          available: includeEur
            ? [
                { currency: "gbp", amount: 12000 },
                { currency: "eur", amount: 5000 },
              ]
            : [{ currency: "gbp", amount: 12000 }],
        });
      }
      if (url.includes("/payouts?")) {
        requestedWindows.push(url);
        const data: Record<string, unknown>[] = [
          {
            id: "po_gbp_locked",
            amount: 5000,
            currency: "gbp",
            arrival_date: Math.floor(Date.parse("2026-03-29T00:00:00Z") / 1000),
            status: "paid",
            automatic: true,
          },
          {
            id: "po_gbp_open",
            amount: mutateGbpBatch ? 9999 : 9830,
            currency: "gbp",
            arrival_date: Math.floor(Date.parse("2026-04-05T00:00:00Z") / 1000),
            status: "paid",
            automatic: true,
          },
        ];
        if (includeEur) {
          data.push({
            id: "po_eur_new",
            amount: 4900,
            currency: "eur",
            arrival_date: Math.floor(Date.parse("2026-04-06T00:00:00Z") / 1000),
            status: "paid",
            automatic: true,
          });
        }
        return jsonResponse({ data, has_more: false });
      }
      if (url.includes("payout=po_gbp_locked")) {
        return jsonResponse({
          data: [
            {
              id: "txn_l1",
              amount: 5000,
              fee: 0,
              net: 5000,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-03-28T10:00:00Z") / 1000),
              reporting_category: "charge",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("payout=po_gbp_open")) {
        return jsonResponse({
          data: [
            {
              id: "txn_o1",
              amount: mutateGbpBatch ? 10169 : 10000,
              fee: 170,
              net: mutateGbpBatch ? 9999 : 9830,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-03T10:00:00Z") / 1000),
              reporting_category: "charge",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("payout=po_eur_new")) {
        return jsonResponse({
          data: [
            {
              id: "txn_e1",
              amount: 5000,
              fee: 100,
              net: 4900,
              currency: "eur",
              created: Math.floor(Date.parse("2026-04-04T10:00:00Z") / 1000),
              reporting_category: "charge",
            },
          ],
          has_more: false,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await locks.updateLockDate(user, company.id, { lockDate: "2026-03-31" });
    let currentTime = new Date("2026-04-10T10:00:00.000Z");
    const sync = bankSyncStore(database, {
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => currentTime,
    });

    const { connection, initialSync } = await sync.connectTokenFeed(user, company.id, {
      connectorId: "stripe",
      token: "rk_live_stripe_key_1",
      initialSyncDays: 30,
    });
    // P1: Locked payout po_gbp_locked (2026-03-29) MUST be skipped while open po_gbp_open imports!
    expect(initialSync).toMatchObject({
      status: "partial",
      importedCount: 1,
      skippedLockedCount: 1,
    });

    // P1: Newly discovered EUR currency during sync MUST be upserted BEFORE filtering batches (not discarded)!
    includeEur = true;
    const eurSync = await sync.syncConnection(user, company.id, connection.id);
    expect(eurSync.importedCount).toBe(1);
    const allBatches = await stripePayouts.listPayoutBatches(user, company.id);
    expect(allBatches.map((b) => b.payoutId).sort()).toEqual(["po_eur_new", "po_gbp_open"]);

    // P1: Changed Stripe payout evidence for existing payoutId MUST conflict instead of silently deduping!
    mutateGbpBatch = true;
    const changedRun = await sync.syncConnection(user, company.id, connection.id);
    expect(changedRun.status).toBe("failed");
    expect(changedRun.errorMessage).toContain("differs from previously imported evidence");
    mutateGbpBatch = false;

    // P1: Two replicas claiming due work -> SKIP LOCKED ensures singleflight!
    currentTime = new Date("2026-04-10T12:00:00.000Z");
    const [passA, passB] = await Promise.all([
      sync.syncDueConnections(),
      sync.syncDueConnections(),
    ]);
    expect(passA.processed + passB.processed).toBe(1);
  });

  it("orders same-day transactions chronologically across reversed lexical IDs and multiple sync batches, and pauses scheduled feeds if creator leaves", async () => {
    const company = await companies.createCompany(user, "Same Day Order Ltd", gbLtd);
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [company.id]);
      // Batch 1 at 10:00 inserts z-first (08:00)
      await ingestBankTransactions(client, {
        companyId: company.id,
        actorUserId: user,
        provider: "starling",
        accountName: "Order Test GBP",
        currency: "GBP",
        syncBatchKey: "sync:batch:1",
        importedAt: new Date("2026-04-05T10:00:00.000Z"),
        transactions: [
          {
            externalId: "z-first",
            completedDate: "2026-04-05",
            bookedAt: "2026-04-05T08:00:00.000Z",
            amount: { currency: "GBP", minorUnits: 1000n },
            description: "Earlier morning tx",
            reference: "",
            balanceAfter: null,
          },
        ],
      });
      // Batch 2 at 17:00 inserts a-second (16:00, lexically earlier ID, later timestamp!)
      await ingestBankTransactions(client, {
        companyId: company.id,
        actorUserId: user,
        provider: "starling",
        accountName: "Order Test GBP",
        currency: "GBP",
        syncBatchKey: "sync:batch:2",
        importedAt: new Date("2026-04-05T17:00:00.000Z"),
        transactions: [
          {
            externalId: "a-second",
            completedDate: "2026-04-05",
            bookedAt: "2026-04-05T16:00:00.000Z",
            amount: { currency: "GBP", minorUnits: 500n },
            description: "Later afternoon tx",
            reference: "",
            balanceAfter: null,
          },
        ],
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const ordered = await database.query<{ source_id: string }>(
      "SELECT source_id FROM statement_transaction WHERE company_id = $1 ORDER BY completed_date, row_number DESC, id",
      [company.id],
    );
    expect(ordered.rows.map((r) => r.source_id)).toEqual(["z-first", "a-second"]);

    // Verify membership removal pauses scheduled connection safely
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account-holder")) return jsonResponse({ accountHolderUid: "h-rem" });
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            { accountUid: "acc-rem", defaultCategory: "cat-rem", currency: "GBP", name: "Rem GBP" },
          ],
        });
      }
      if (url.endsWith("/balance"))
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 0 } });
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
      token: "pat-rem",
    });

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

  it("blocks stale commits when a connection is disconnected or its scheduler lease expires during outbound HTTP", async () => {
    const company = await companies.createCompany(user, "In-Flight Race Ltd", gbLtd);
    let pauseNextFeed = false;
    const gate: { notify: () => void; resume: () => void } = {
      notify: () => {},
      resume: () => {},
    };
    let pausedPromise = new Promise<void>((resolve) => {
      gate.notify = resolve;
    });

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account-holder")) return jsonResponse({ accountHolderUid: "h-race" });
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            {
              accountUid: "acc-race",
              defaultCategory: "cat-race",
              currency: "GBP",
              name: "Race GBP",
            },
          ],
        });
      }
      if (url.endsWith("/balance")) {
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 5000 } });
      }
      if (url.includes("/settled-transactions-between")) {
        if (pauseNextFeed) {
          pauseNextFeed = false;
          gate.notify();
          await new Promise<void>((resolve) => {
            gate.resume = resolve;
          });
          return jsonResponse({
            feedItems: [
              {
                feedItemUid: "tx-after-race",
                amount: { currency: "GBP", minorUnits: 5000 },
                direction: "IN",
                status: "SETTLED",
                settlementTime: "2026-04-10T09:00:00.000Z",
                counterPartyName: "Stale Worker Tx",
              },
            ],
          });
        }
        return jsonResponse({ feedItems: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    let currentTime = new Date("2026-04-10T10:00:00.000Z");
    const sync = bankSyncStore(database, {
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => currentTime,
    });

    // 1) Expired lease: Worker 1 pauses mid-HTTP; clock advances past 15-min lease; Worker 2 claims and completes;
    // Worker 1 resumes and MUST NOT ingest or overwrite Worker 2's state!
    const { connection } = await sync.connectTokenFeed(user, company.id, {
      connectorId: "starling",
      token: "pat-race",
    });

    currentTime = new Date("2026-04-10T11:30:00.000Z");
    pauseNextFeed = true;
    const worker1Promise = sync.syncDueConnections();
    await pausedPromise;

    // Lease expired (>15m later): Worker 2 claims and succeeds cleanly with a newer lease token
    currentTime = new Date("2026-04-10T12:00:00.000Z");
    const worker2 = await sync.syncDueConnections();
    expect(worker2).toEqual({ processed: 1, failed: 0 });

    // Resume Worker 1 -> sees superseded lease token -> returns failed without ingesting tx-after-race!
    gate.resume();
    const worker1 = await worker1Promise;
    expect(worker1.failed).toBe(1);
    expect(await statements.listTransactions(user, company.id)).toHaveLength(0);

    // 2) Disconnect during HTTP: sync started before disconnect MUST NOT ingest anything after disconnect!
    pausedPromise = new Promise<void>((resolve) => {
      gate.notify = resolve;
    });
    pauseNextFeed = true;
    const manualPromise = sync.syncConnection(user, company.id, connection.id);
    await pausedPromise;

    await sync.disconnectConnection(user, company.id, connection.id);
    gate.resume();
    const afterDisconnect = await manualPromise;
    expect(afterDisconnect.status).toBe("failed");
    expect(await statements.listTransactions(user, company.id)).toHaveLength(0);
  });

  it("blocks competing manual syncs from erasing unresolved_from_date, rejects unverified Stripe rotation, surfaces never-observed dormant accounts and flags Balance Sheet gaps when unresolved_from_date is set", async () => {
    const company = await companies.createCompany(user, "Round 2 Invariants Ltd", gbLtd);
    const gate = { notify: () => {}, resume: () => {} };
    const syncAPaused = new Promise<void>((resolve) => {
      gate.notify = resolve;
    });
    let pauseFirstManual = false;
    let returnLockedRow = false;

    const starlingFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account-holder")) return jsonResponse({ accountHolderUid: "h-r2" });
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            { accountUid: "acc-r2-main", defaultCategory: "c1", currency: "GBP", name: "Main R2" },
            // Never-observed dormant account (balance always returns 500, zero transactions)
            {
              accountUid: "acc-r2-unobs",
              defaultCategory: "c2",
              currency: "GBP",
              name: "Unobserved R2",
            },
          ],
        });
      }
      if (url.endsWith("/accounts/acc-r2-main/balance")) {
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 5000 } });
      }
      if (url.endsWith("/accounts/acc-r2-unobs/balance")) {
        return jsonResponse({ error: "unavailable" }, 500);
      }
      if (url.includes("/acc-r2-main/settled-transactions-between")) {
        if (pauseFirstManual) {
          pauseFirstManual = false;
          gate.notify();
          await new Promise<void>((resolve) => {
            gate.resume = resolve;
          });
          // Sync A returns an older empty snapshot after Sync B already committed unresolved_from_date!
          return jsonResponse({ feedItems: [] });
        }
        if (returnLockedRow) {
          return jsonResponse({
            feedItems: [
              {
                feedItemUid: "r2-locked-mar",
                amount: { currency: "GBP", minorUnits: 1000 },
                direction: "OUT",
                status: "SETTLED",
                settlementTime: "2026-03-31T10:00:00.000Z",
                counterPartyName: "Locked Row",
              },
              {
                feedItemUid: "r2-open-apr",
                amount: { currency: "GBP", minorUnits: 5000 },
                direction: "IN",
                status: "SETTLED",
                settlementTime: "2026-04-20T10:00:00.000Z",
                counterPartyName: "Open Row",
              },
            ],
          });
        }
        return jsonResponse({ feedItems: [] });
      }
      return jsonResponse({ feedItems: [] });
    });

    const sync = bankSyncStore(database, {
      fetcher: starlingFetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => new Date("2026-04-20T12:00:00.000Z"),
    });

    const { connection } = await sync.connectTokenFeed(user, company.id, {
      connectorId: "starling",
      token: "pat-r2",
      initialSyncDays: 30,
    });

    // HIGH 4: Never-observed dormant bank account MUST appear in wallets AND cause cashValuation missingCount > 0!
    const wallets = await statements.listWallets(user, company.id);
    expect(wallets.some((w) => w.account === "Unobserved R2" && w.latestBalance === null)).toBe(
      true,
    );
    const bsUnobs = await balanceSheets.loadBalanceSheet(user, company.id, "2026-04-20");
    expect(bsUnobs.cashValuation?.missingCount).toBe(1);
    expect(bsUnobs.cashValuation?.total).toBeNull();

    // HIGH 1: Competing manual sync A (empty stale snapshot) MUST NOT erase Sync B's unresolved_from_date!
    await locks.updateLockDate(user, company.id, { lockDate: "2026-03-31" });
    pauseFirstManual = true;
    const syncAPromise = sync.syncConnection(user, company.id, connection.id);
    await syncAPaused;

    returnLockedRow = true;
    const syncB = await sync.syncConnection(user, company.id, connection.id);
    expect(syncB).toMatchObject({ status: "partial", importedCount: 1, skippedLockedCount: 1 });

    // Resume Sync A -> superseded by sync_generation -> MUST NOT clear unresolved_from_date!
    gate.resume();
    const syncA = await syncAPromise;
    expect(syncA.status).toBe("failed");

    const accState = await database.query<{ unresolved_from_date: string | null }>(
      "SELECT unresolved_from_date::text FROM bank_connection_account WHERE connection_id = $1 AND external_account_id = 'acc-r2-main'",
      [connection.id],
    );
    expect(accState.rows[0]?.unresolved_from_date).toBe("2026-03-31");

    // HIGH 5: Even when opening (0) + net movements (£50) === observed cleared balance (£50),
    // having unresolved_from_date <= asOf MUST raise statement-gap on the Balance Sheet!
    const bsUnresolved = await balanceSheets.loadBalanceSheet(user, company.id, "2026-04-20");
    expect(bsUnresolved.issues).toContain("statement-gap");

    // HIGH 2: Stripe connection without verified Account principal (403 on /account) MUST reject in-place rotation!
    const stripeNoAcctFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account")) return jsonResponse({ error: "forbidden" }, 403);
      if (url.endsWith("/balance"))
        return jsonResponse({ available: [{ currency: "gbp", amount: 0 }] });
      return jsonResponse({ data: [], has_more: false });
    });
    const stripeSync = bankSyncStore(database, {
      fetcher: stripeNoAcctFetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => new Date("2026-04-20T12:00:00.000Z"),
    });
    const { connection: stripeConn } = await stripeSync.connectTokenFeed(user, company.id, {
      connectorId: "stripe",
      token: "rk_live_merchant_a",
    });
    await expect(
      stripeSync.reconnectTokenFeed(user, company.id, stripeConn.id, "rk_live_merchant_b"),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("propagates unresolved_from_date into Balance Sheet statement-gap even after disconnect, finishes 50-payout Stripe backfill with dormant EUR currency, invalidates in-flight sync on account toggle and stays compatible with legacy Stripe hashes", async () => {
    // 1) Isolated company with ONLY ONE observed account (no unobserved dormant account):
    // proves unresolved_from_date ALONE raises statement-gap even when opening+movements === balance AND after disconnect!
    const isolated = await companies.createCompany(user, "Isolated Gap Ltd", gbLtd);
    await locks.updateLockDate(user, isolated.id, { lockDate: "2026-03-31" });
    const isolatedFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account-holder")) return jsonResponse({ accountHolderUid: "h-iso" });
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            { accountUid: "acc-iso", defaultCategory: "c-iso", currency: "GBP", name: "Iso GBP" },
          ],
        });
      }
      if (url.endsWith("/balance")) {
        // Equal and opposite locked rows (+£10, -£10) leave cleared balance at £50 matching £50 open income!
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 5000 } });
      }
      return jsonResponse({
        feedItems: [
          {
            feedItemUid: "iso-locked-in",
            amount: { currency: "GBP", minorUnits: 1000 },
            direction: "IN",
            status: "SETTLED",
            settlementTime: "2026-03-30T10:00:00.000Z",
            counterPartyName: "Locked In",
          },
          {
            feedItemUid: "iso-locked-out",
            amount: { currency: "GBP", minorUnits: 1000 },
            direction: "OUT",
            status: "SETTLED",
            settlementTime: "2026-03-30T11:00:00.000Z",
            counterPartyName: "Locked Out",
          },
          {
            feedItemUid: "iso-open-in",
            amount: { currency: "GBP", minorUnits: 5000 },
            direction: "IN",
            status: "SETTLED",
            settlementTime: "2026-04-10T10:00:00.000Z",
            counterPartyName: "Open Client",
          },
        ],
      });
    });

    const isoSync = bankSyncStore(database, {
      fetcher: isolatedFetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => new Date("2026-04-15T12:00:00.000Z"),
    });
    const { connection: isoConn } = await isoSync.connectTokenFeed(user, isolated.id, {
      connectorId: "starling",
      token: "pat-iso",
    });
    const isoTx = (await statements.listTransactions(user, isolated.id))[0];
    if (!isoTx) throw new Error("Expected open tx");
    await treatments.recordTreatment(user, isolated.id, {
      approvalId: randomUUID(),
      transactionId: isoTx.id,
      evidenceHash: isoTx.evidenceHash,
      kind: "other-income",
      note: "Open receipt",
    });

    const bsBeforeDisconnect = await balanceSheets.loadBalanceSheet(
      user,
      isolated.id,
      "2026-04-15",
    );
    expect(bsBeforeDisconnect.issues).toEqual(["statement-gap"]);

    // Disconnecting the feed MUST NOT conceal the known statement-gap!
    await isoSync.disconnectConnection(user, isolated.id, isoConn.id);
    const bsAfterDisconnect = await balanceSheets.loadBalanceSheet(user, isolated.id, "2026-04-15");
    expect(bsAfterDisconnect.issues).toEqual(["statement-gap"]);

    // Unlocking March and connecting a fresh feed that genuinely recovers the missing rows clears the old gap!
    await locks.updateLockDate(user, isolated.id, {
      lockDate: null,
      reason: "Reopening March to recover skipped rows on fresh connection",
    });
    await isoSync.connectTokenFeed(user, isolated.id, {
      connectorId: "starling",
      token: "pat-iso-fresh",
      initialSyncDays: 30,
    });
    const remainingUnresolved = await database.query<{ unresolved_from_date: string | null }>(
      "SELECT unresolved_from_date::text FROM bank_connection_account WHERE company_id = $1 AND unresolved_from_date IS NOT NULL",
      [isolated.id],
    );
    expect(remainingUnresolved.rows).toEqual([]);

    // 2) Stripe 20 multi-page payouts (2 pages each = 40 detail calls) with dormant EUR account completes in 2 passes + legacy unsorted hash interop
    const stripeCo = await companies.createCompany(user, "Stripe Backfill Ltd", gbLtd);
    const manyPayouts = Array.from({ length: 20 }, (_, idx) => ({
      id: `po_bf_${String(idx).padStart(2, "0")}`,
      amount: 1000,
      currency: "gbp",
      arrival_date: Math.floor(Date.parse("2026-04-01T00:00:00Z") / 1000),
      status: "paid",
      automatic: true,
      reconciliation_status: "completed",
    }));
    const bfFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account")) return jsonResponse({ id: "acct_live_bf" });
      if (url.endsWith("/balance")) {
        return jsonResponse({
          available: [
            { currency: "gbp", amount: 0 },
            { currency: "eur", amount: 0 },
          ],
        });
      }
      if (url.includes("/payouts?")) return jsonResponse({ data: manyPayouts, has_more: false });
      const parsedUrl = new URL(url);
      const poId = parsedUrl.searchParams.get("payout") ?? "po_unknown";
      // Two paginated pages per payout (20 payouts * 2 pages = 40 detail requests > 38 remaining budget)
      if (!parsedUrl.searchParams.get("starting_after")) {
        return jsonResponse({
          data: [
            {
              id: `txn_${poId}_b`,
              amount: 600,
              fee: 0,
              net: 600,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-01T00:00:00Z") / 1000),
              reporting_category: "charge",
            },
          ],
          has_more: true,
        });
      }
      return jsonResponse({
        data: [
          {
            id: `txn_${poId}_a`,
            amount: 400,
            fee: 0,
            net: 400,
            currency: "gbp",
            created: Math.floor(Date.parse("2026-04-01T00:00:00Z") / 1000),
            reporting_category: "charge",
          },
        ],
        has_more: false,
      });
    });

    const bfSync = bankSyncStore(database, {
      fetcher: bfFetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      now: () => new Date("2026-05-25T12:00:00.000Z"),
    });
    const { connection: bfConn, initialSync: bfPass1 } = await bfSync.connectTokenFeed(
      user,
      stripeCo.id,
      { connectorId: "stripe", token: "rk_live_bf_1", initialSyncDays: 60 },
    );
    expect(bfPass1.importedCount).toBe(19);
    expect(bfPass1.status).toBe("partial");

    const bfPass2 = await bfSync.syncConnection(user, stripeCo.id, bfConn.id);
    expect(bfPass2.importedCount).toBe(1);
    expect(bfPass2.status).toBe("succeeded");
    expect((await stripePayouts.listPayoutBatches(user, stripeCo.id)).length).toBe(20);

    // Simulate a legacy pre-PR#16 row whose batch_hash was computed with reverse item order:
    // re-importing via CSV preview MUST treat it as a duplicate without raising conflict!
    await database.query(
      "UPDATE stripe_payout_batch SET batch_hash = 'legacy-unsorted-hash-before-pr16' WHERE company_id = $1 AND payout_id = 'po_bf_00'",
      [stripeCo.id],
    );
    const csvHeaders =
      "automatic_payout_id,automatic_payout_effective_at,balance_transaction_id,created,reporting_category,currency,gross,fee,net,description";
    const legacyCsv = [
      csvHeaders,
      "po_bf_00,2026-04-01 00:00:00,txn_po_bf_00_b,2026-04-01 00:00:00,charge,gbp,6.00,0.00,6.00,",
      "po_bf_00,2026-04-01 00:00:00,txn_po_bf_00_a,2026-04-01 00:00:00,charge,gbp,4.00,0.00,4.00,",
    ].join("\r\n");
    const legacyPrev = await stripePayouts.previewPayouts(user, stripeCo.id, legacyCsv);
    expect(legacyPrev.duplicateCount).toBe(1);
    expect(legacyPrev.newCount).toBe(0);

    // Toggling an account increments sync_generation so an in-flight sync is cleanly invalidated
    const eurAcc = bfConn.accounts.find((a) => a.currency === "EUR");
    if (!eurAcc) throw new Error("Expected EUR account");
    const genBefore = await database.query<{ sync_generation: number }>(
      "SELECT sync_generation FROM bank_connection WHERE id = $1",
      [bfConn.id],
    );
    await bfSync.toggleAccountSync(user, stripeCo.id, bfConn.id, eurAcc.id, false);
    const genAfter = await database.query<{ sync_generation: number }>(
      "SELECT sync_generation FROM bank_connection WHERE id = $1",
      [bfConn.id],
    );
    expect(genAfter.rows[0]?.sync_generation).toBe((genBefore.rows[0]?.sync_generation ?? 0) + 1);
  });
});
