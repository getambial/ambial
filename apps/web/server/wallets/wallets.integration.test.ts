import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { strFromU8, unzipSync } from "fflate";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { cashValuation } from "../balance-sheet/cash-valuation";
import { checkStatementHistory } from "../balance-sheet/evidence";
import { ingestBankTransactions } from "../bank-sync/ingest";
import { handleBankOAuthCallback } from "../bank-sync/oauth-callback";
import {
  defaultBankConnectorRegistry,
  getBankConnector,
  syncedBankProvidersFromRegistry,
} from "../bank-sync/registry";
import { bankSyncStore } from "../bank-sync/store";
import type {
  BankConnectorRegistryMap,
  OAuthBankTransactionConnector,
  TokenBankTransactionConnector,
} from "../bank-sync/types";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { accountantPackStore } from "../export/accountant-pack";
import { statementStore } from "../imports/statement-store";
import { openingBalanceStore } from "../opening-balances/store";
import { periodLockStore } from "../period-locks/store";
import { reportingStore } from "../reporting/store";
import { vatReturnStore } from "../vat-return/store";
import { walletStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

function syntheticBankConnector(id: string): TokenBankTransactionConnector {
  return {
    descriptor: {
      id,
      name: "Synthetic Bank",
      authKind: "token",
      dataKind: "bank-transactions",
      available: true,
      setupHint: "Synthetic connector",
      docsUrl: "/docs/bank-sync",
    },
    authKind: "token",
    dataKind: "bank-transactions",
    statementProvider: id,
    isConfigured: () => true,
    async validateAndDiscover() {
      return {
        displayName: "Synthetic Bank",
        principalId: `principal_${id}`,
        accounts: [
          {
            externalAccountId: `ext_${id}_eur`,
            accountName: "Nordigen EUR",
            currency: "EUR",
            latestBalanceMinorUnits: 25000n,
            latestBalanceDate: "2026-04-04",
            latestBalanceAt: "2026-04-04T08:00:00Z",
          },
        ],
      };
    },
    async syncAccount() {
      return {
        transactions: [
          {
            externalId: `${id}_tx_1`,
            completedDate: "2026-04-03",
            bookedAt: "2026-04-03T10:00:00Z",
            amount: { currency: "EUR", minorUnits: -5000n },
            description: "Synthetic EU SaaS",
            reference: "SYN-1",
          },
        ],
        latestBalanceMinorUnits: 25000n,
        latestBalanceDate: "2026-04-04",
        latestBalanceAt: "2026-04-04T08:00:00Z",
      };
    },
  };
}

integration("durable wallets, semantic providers, and European CSV imports", () => {
  const schema = `wallets_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const owner = randomUUID();
  const viewer = randomUUID();
  const bookkeeper = randomUUID();
  const accountant = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    for (const [id, name] of [
      [owner, "Wallet Owner"],
      [viewer, "Wallet Viewer"],
      [bookkeeper, "Wallet Bookkeeper"],
      [accountant, "Wallet Accountant"],
    ] as const) {
      await database.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [id, name, `${id}@example.test`],
      );
    }
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  async function addMember(companyId: string, userId: string, role: string) {
    await database.query(
      "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, $3)",
      [companyId, userId, role],
    );
  }

  async function seedSyncedRow(params: {
    companyId: string;
    userId: string;
    provider: string;
    account: string;
    currency: string;
    date: string;
    sourceId: string;
    amountMinorUnits: string;
    description: string;
    balanceMinorUnits?: string;
    observedAtIso?: string;
  }) {
    const id = randomUUID();
    const evidence = {
      rowNumber: 2,
      account: params.account,
      transactionId: params.sourceId,
      type: BigInt(params.amountMinorUnits) < 0n ? "DEBIT" : "CREDIT",
      completedDate: params.date,
      description: params.description,
      reference: "",
      amount: { currency: params.currency, minorUnits: params.amountMinorUnits },
      paymentAmount: { currency: params.currency, minorUnits: params.amountMinorUnits },
      originalAmount: { currency: params.currency, minorUnits: params.amountMinorUnits },
      fee: { currency: params.currency, minorUnits: "0" },
      balance: { currency: params.currency, minorUnits: "0" },
      balanceMissing: true,
      exchangeRate: null,
    };
    const evidenceHash = `hash_${params.sourceId}`;
    const walletId = `wal_${randomUUID().slice(0, 16)}`;
    await database.query(
      "INSERT INTO wallet (id, company_id, name, currency) VALUES ($1, $2, $3, $4)",
      [walletId, params.companyId, params.account, params.currency],
    );
    await database.query(
      `INSERT INTO wallet_source (company_id, wallet_id, provider, account_name, currency)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (company_id, provider, account_name, currency) DO NOTHING`,
      [params.companyId, walletId, params.provider, params.account, params.currency],
    );
    await database.query(
      `INSERT INTO statement_transaction (
         id, company_id, provider, account, currency, source_id, completed_date,
         row_number, evidence, evidence_hash, source_file_hash, imported_by, imported_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::date,2,$8::jsonb,$9,$10,$11,$12::timestamptz)`,
      [
        id,
        params.companyId,
        params.provider,
        params.account,
        params.currency,
        params.sourceId,
        params.date,
        JSON.stringify(evidence),
        evidenceHash,
        `sync_${params.provider}_${params.sourceId}`,
        params.userId,
        params.observedAtIso ?? `${params.date}T12:00:00Z`,
      ],
    );
    if (params.balanceMinorUnits !== undefined) {
      const connectionId = randomUUID();
      const accountId = randomUUID();
      await database.query(
        `INSERT INTO bank_connection (
           id, company_id, connector_id, display_name, auth_kind, status,
           credentials_encrypted, credentials_iv, credentials_tag, created_by
         ) VALUES ($1,$2,$3,$4,'token','active','enc','iv','tag',$5)`,
        [connectionId, params.companyId, params.provider, params.account, params.userId],
      );
      await database.query(
        `INSERT INTO bank_connection_account (
           id, connection_id, company_id, external_account_id, account_name, currency
         ) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          accountId,
          connectionId,
          params.companyId,
          `ext_${params.sourceId}`,
          params.account,
          params.currency,
        ],
      );
      await database.query(
        `INSERT INTO bank_account_balance_observation (
           id, company_id, account_id, provider, account_name, currency, balance_minor_units, observed_date, observed_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9::timestamptz)`,
        [
          randomUUID(),
          params.companyId,
          accountId,
          params.provider,
          params.account,
          params.currency,
          params.balanceMinorUnits,
          params.date,
          params.observedAtIso ?? `${params.date}T12:00:00Z`,
        ],
      );
    }
    return { id, evidenceHash };
  }

  it("unifies CSV and live-feed sources into one durable wallet with continuous balance-sheet reconciliation", async () => {
    const company = await companyStore(database).createCompany(owner, "Wallet Continuity Ltd");
    const statements = statementStore(database);
    const wallets = walletStore(database);
    const openings = openingBalanceStore(database);
    const expenses = expenseStore(database);
    const balanceSheet = balanceSheetStore(database);

    // 1. Import historical CSV rows (Apr 2: -£20 -> £80, Apr 3: -£10 -> £70)
    const csvInput = [
      "Date,Description,Amount,Balance",
      "02/04/2026,Hosting,-20.00,80.00",
      "03/04/2026,Domain,-10.00,70.00",
    ].join("\n");
    const csvMapping = {
      accountName: "Historical CSV",
      currency: "GBP" as const,
      dateColumn: "Date",
      dateFormat: "uk" as const,
      descriptionColumn: "Description",
      amountMode: "signed" as const,
      amountColumn: "Amount",
      balanceColumn: "Balance",
    };
    const preview = await statements.previewGenericCsv(owner, company.id, csvInput, csvMapping);
    await statements.confirmGenericCsv(owner, company.id, csvInput, csvMapping, preview.fileHash);

    // 2. Save opening balance £100 as at Apr 1 on the CSV wallet
    await openings.saveOpeningBalance(owner, company.id, {
      accountKind: "wallet",
      provider: "csv",
      account: "Historical CSV",
      currency: "GBP",
      asOfDate: "2026-04-01",
      amount: "100.00",
      operationId: randomUUID(),
    });

    // 3. Seed a live Starling row on Apr 4 (-£5, balanceMissing: true) with API balance observation £65
    await seedSyncedRow({
      companyId: company.id,
      userId: owner,
      provider: "starling",
      account: "Starling Business",
      currency: "GBP",
      date: "2026-04-04",
      sourceId: "starling_apr4",
      amountMinorUnits: "-500",
      description: "Coffee",
      balanceMinorUnits: "6500",
      observedAtIso: "2026-04-05T09:00:00Z",
    });

    // Approve all 3 expenses so Balance Sheet has no unreviewed items
    const allTx = await statements.listTransactions(owner, company.id);
    expect(allTx).toHaveLength(3);
    const catRes = await database.query<{ id: string; name: string }>(
      "SELECT id, name FROM company_expense_category WHERE company_id = $1 AND NOT archived ORDER BY id LIMIT 1",
      [company.id],
    );
    const category = catRes.rows[0];
    expect(category).toBeDefined();
    await expenses.recordExpenses(owner, company.id, {
      category: category?.id ?? "",
      categoryName: category?.name ?? "",
      approvalId: randomUUID(),
      transactions: allTx.map((tx) => ({
        transactionId: tx.id,
        evidenceHash: tx.evidenceHash,
      })),
    });

    // Before linking: 2 separate wallets
    const beforeWallets = await statements.listWallets(owner, company.id);
    expect(beforeWallets).toHaveLength(2);
    const csvWallet = beforeWallets.find((w) => w.provider === "csv");
    const starlingWallet = beforeWallets.find((w) => w.provider === "starling");
    expect(csvWallet?.walletId).toBeTruthy();
    expect(starlingWallet?.walletId).toBeTruthy();
    expect(csvWallet?.walletId).not.toBe(starlingWallet?.walletId);

    const targetWalletId = csvWallet?.walletId ?? "";

    // 4. Link live Starling source into the CSV wallet and rename it
    await wallets.linkWalletSource(owner, company.id, {
      targetWalletId,
      provider: "starling",
      accountName: "Starling Business",
      currency: "GBP",
    });
    const renamed = await wallets.renameWallet(
      owner,
      company.id,
      targetWalletId,
      "Main Operating Account",
    );
    expect(renamed.name).toBe("Main Operating Account");
    expect(renamed.sources).toHaveLength(2);

    // 5. After linking: 1 unified wallet, unified walletId on all 3 rows, unified opening balance, clean Balance Sheet
    const afterWallets = await statements.listWallets(owner, company.id);
    expect(afterWallets).toHaveLength(1);
    expect(afterWallets[0]).toMatchObject({
      walletId: targetWalletId,
      account: "Main Operating Account",
      currency: "GBP",
      rowCount: 3,
      earliestDate: "2026-04-02",
      latestDate: "2026-04-04",
      latestBalance: { currency: "GBP", minorUnits: "6500" },
      latestBalanceSource: "api",
    });
    expect(afterWallets[0]?.sources).toHaveLength(2);

    const unifiedTx = await statements.listTransactions(owner, company.id);
    expect(new Set(unifiedTx.map((tx) => tx.walletId))).toEqual(new Set([targetWalletId]));

    const openingState = await openings.loadOpeningBalances(owner, company.id);
    expect(openingState.wallets).toHaveLength(1);
    expect(openingState.wallets[0]?.walletId).toBe(targetWalletId);
    expect(openingState.balances).toHaveLength(1);
    const savedOpening = openingState.balances[0];
    expect(savedOpening?.accountKind).toBe("wallet");
    if (savedOpening?.accountKind === "wallet") {
      expect(savedOpening.walletId).toBe(targetWalletId);
    }

    // 5b. Updating opening balance after renaming wallet uses durable walletId (no phantom wallet or conflict)
    const existingOpening = openingState.balances[0];
    expect(existingOpening?.accountKind).toBe("wallet");
    const updatedOpening = await openings.saveOpeningBalance(owner, company.id, {
      accountKind: "wallet",
      walletId: targetWalletId,
      provider: "csv",
      account: "Main Operating Account",
      currency: "GBP",
      asOfDate: "2026-04-01",
      amount: "100.00",
      expectedId: existingOpening?.id ?? null,
      expectedRevision: existingOpening?.revision ?? null,
      operationId: randomUUID(),
    });
    expect(updatedOpening.revision).toBe(2);
    expect((await wallets.listWallets(owner, company.id)).length).toBe(1);

    const bs = await balanceSheet.loadBalanceSheet(owner, company.id, "2026-04-30");
    expect(bs.issues).toEqual([]);
    const cashLine = bs.lines.find((line) => line.account === "cash");
    expect(cashLine?.amount).toEqual({ currency: "GBP", minorUnits: "6500" });

    // 6. Real gap on the unified wallet is still caught (corrupt API observation to £99.99)
    await database.query(
      "UPDATE bank_account_balance_observation SET balance_minor_units = 9999 WHERE company_id = $1",
      [company.id],
    );
    const brokenBs = await balanceSheet.loadBalanceSheet(owner, company.id, "2026-04-30");
    expect(brokenBs.issues).toContain("statement-gap");
  }, 20_000);

  it("enforces wallet currency integrity, dual opening-balance conflict guards, and role permissions", async () => {
    const company = await companyStore(database).createCompany(owner, "Wallet Guards Ltd");
    const otherCompany = await companyStore(database).createCompany(owner, "Other Company Ltd");
    await addMember(company.id, viewer, "viewer");
    await addMember(company.id, bookkeeper, "bookkeeper");
    await addMember(company.id, accountant, "accountant");

    const wallets = walletStore(database);
    const openings = openingBalanceStore(database);

    await seedSyncedRow({
      companyId: company.id,
      userId: owner,
      provider: "starling",
      account: "GBP Feed",
      currency: "GBP",
      date: "2026-04-02",
      sourceId: "g1",
      amountMinorUnits: "1000",
      description: "In",
      balanceMinorUnits: "1000",
    });
    await seedSyncedRow({
      companyId: company.id,
      userId: owner,
      provider: "csv",
      account: "GBP CSV",
      currency: "GBP",
      date: "2026-04-01",
      sourceId: "g2",
      amountMinorUnits: "1000",
      description: "In",
    });
    await seedSyncedRow({
      companyId: company.id,
      userId: owner,
      provider: "starling",
      account: "EUR Feed",
      currency: "EUR",
      date: "2026-04-02",
      sourceId: "e1",
      amountMinorUnits: "1000",
      description: "In",
      balanceMinorUnits: "1000",
    });

    const list = await wallets.listWallets(owner, company.id);
    const gbpFeed = list.find((w) => w.name === "GBP Feed");
    const eurFeed = list.find((w) => w.name === "EUR Feed");
    expect(gbpFeed).toBeDefined();
    expect(eurFeed).toBeDefined();
    const gbpFeedId = gbpFeed?.id ?? "";
    const eurFeedId = eurFeed?.id ?? "";

    // Role enforcement: viewer, bookkeeper, and accountant lack settings.manage; owner allowed; cross-company blocked
    await expect(wallets.renameWallet(viewer, company.id, gbpFeedId, "Nope")).rejects.toMatchObject(
      { code: "validation" },
    );
    await expect(
      wallets.renameWallet(bookkeeper, company.id, gbpFeedId, "Nope"),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wallets.renameWallet(accountant, company.id, gbpFeedId, "Nope"),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wallets.renameWallet(owner, otherCompany.id, gbpFeedId, "Cross-tenant"),
    ).rejects.toMatchObject({ code: "not-found" });
    const ownerRenamed = await wallets.renameWallet(owner, company.id, gbpFeedId, "GBP Main");
    expect(ownerRenamed.name).toBe("GBP Main");

    // Cross-currency link rejected at application layer
    await expect(
      wallets.linkWalletSource(owner, company.id, {
        targetWalletId: gbpFeedId,
        provider: "starling",
        accountName: "EUR Feed",
        currency: "EUR",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Composite FK enforces same currency at PostgreSQL layer too
    await expect(
      database.query(
        "UPDATE wallet_source SET wallet_id = $1 WHERE company_id = $2 AND wallet_id = $3",
        [gbpFeedId, company.id, eurFeedId],
      ),
    ).rejects.toThrow();

    // Dual opening-balance conflict guard: if both wallets have opening balances, linking fails closed
    await openings.saveOpeningBalance(owner, company.id, {
      accountKind: "wallet",
      provider: "starling",
      account: "GBP Feed",
      currency: "GBP",
      asOfDate: "2026-04-01",
      amount: "50.00",
      operationId: randomUUID(),
    });
    await openings.saveOpeningBalance(owner, company.id, {
      accountKind: "wallet",
      provider: "csv",
      account: "GBP CSV",
      currency: "GBP",
      asOfDate: "2026-04-01",
      amount: "75.00",
      operationId: randomUUID(),
    });
    await expect(
      wallets.linkWalletSource(owner, company.id, {
        targetWalletId: gbpFeedId,
        provider: "csv",
        accountName: "GBP CSV",
        currency: "GBP",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Stale expectedSourceWalletId guard blocks delayed stale relinks while allowing idempotent retry
    const csvWallet = list.find((w) => w.name === "GBP CSV");
    expect(csvWallet).toBeDefined();
    await expect(
      wallets.linkWalletSource(owner, company.id, {
        targetWalletId: gbpFeedId,
        provider: "csv",
        accountName: "GBP CSV",
        currency: "GBP",
        expectedSourceWalletId: "wal_wrong_previous_wallet",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const idempotent = await wallets.linkWalletSource(owner, company.id, {
      targetWalletId: gbpFeedId,
      provider: "starling",
      accountName: "GBP Feed",
      currency: "GBP",
      expectedSourceWalletId: gbpFeedId,
    });
    expect(idempotent.id).toBe(gbpFeedId);

    // Overlapping dates guard: cannot link two sources whose imported transaction dates overlap
    const overlapCo = await companyStore(database).createCompany(owner, "Overlap Guard Ltd");
    await seedSyncedRow({
      companyId: overlapCo.id,
      userId: owner,
      provider: "csv",
      account: "Apr CSV",
      currency: "GBP",
      date: "2026-04-10",
      sourceId: "ov_csv",
      amountMinorUnits: "-5000",
      description: "Hosting",
    });
    await seedSyncedRow({
      companyId: overlapCo.id,
      userId: owner,
      provider: "starling",
      account: "Apr Feed",
      currency: "GBP",
      date: "2026-04-10",
      sourceId: "ov_feed",
      amountMinorUnits: "-5000",
      description: "Hosting",
      balanceMinorUnits: "5000",
    });
    const ovWallets = await wallets.listWallets(owner, overlapCo.id);
    const ovTarget = ovWallets.find((w) => w.name === "Apr CSV");
    expect(ovTarget).toBeDefined();
    await expect(
      wallets.linkWalletSource(owner, overlapCo.id, {
        targetWalletId: ovTarget?.id ?? "",
        provider: "starling",
        accountName: "Apr Feed",
        currency: "GBP",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Period lock guard: cannot relink wallets that hold transactions on or before lock date
    const lockCo = await companyStore(database).createCompany(owner, "Lock Guard Ltd");
    await seedSyncedRow({
      companyId: lockCo.id,
      userId: owner,
      provider: "csv",
      account: "Locked CSV",
      currency: "GBP",
      date: "2026-03-15",
      sourceId: "lk_csv",
      amountMinorUnits: "1000",
      description: "March",
    });
    await seedSyncedRow({
      companyId: lockCo.id,
      userId: owner,
      provider: "starling",
      account: "Open Feed",
      currency: "GBP",
      date: "2026-04-15",
      sourceId: "lk_feed",
      amountMinorUnits: "1000",
      description: "April",
      balanceMinorUnits: "2000",
    });
    await periodLockStore(database).updateLockDate(owner, lockCo.id, {
      lockDate: "2026-03-31",
    });
    const lkWallets = await wallets.listWallets(owner, lockCo.id);
    const lkTarget = lkWallets.find((w) => w.name === "Locked CSV");
    await expect(
      wallets.linkWalletSource(owner, lockCo.id, {
        targetWalletId: lkTarget?.id ?? "",
        provider: "starling",
        accountName: "Open Feed",
        currency: "GBP",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  }, 20_000);

  it("connects, syncs, books expenses, and reconciles a synthetic custom bank-transaction connector end-to-end", async () => {
    const company = await companyStore(database).createCompany(owner, "Semantic Providers Ltd");
    const customRegistry: BankConnectorRegistryMap = {
      ...defaultBankConnectorRegistry,
      "nordigen-test": syntheticBankConnector("nordigen-test"),
    };

    // Registry enforces canonical identity (statementProvider === descriptor.id === registry key)
    const mismatchedRegistry: BankConnectorRegistryMap = {
      "bad-conn": {
        ...syntheticBankConnector("other-provider"),
        descriptor: {
          ...syntheticBankConnector("other-provider").descriptor,
          id: "bad-conn",
        },
      },
    };
    expect(() => syncedBankProvidersFromRegistry(mismatchedRegistry)).toThrow(/must match/);
    expect(() => getBankConnector("bad-conn", mismatchedRegistry)).toThrow(/must match/);

    // Connect and sync through the real bankSyncStore using the custom connector ID
    const syncStore = bankSyncStore(database, {
      registry: customRegistry,
      encryptionSecret: "a".repeat(64),
      now: () => new Date("2026-04-04T08:00:00Z"),
    });
    const connected = await syncStore.connectTokenFeed(owner, company.id, {
      connectorId: "nordigen-test",
      token: "test-token-123",
      displayName: "Nordigen Live",
      initialSyncDays: 30,
    });
    expect(connected.connection.connectorId).toBe("nordigen-test");
    expect(connected.initialSync.importedCount).toBe(1);

    // Approve the custom-provider DEBIT through authoritative expenseStore AND reconcile on Balance Sheet
    const syncedTxs = await statementStore(database, customRegistry).listTransactions(
      owner,
      company.id,
    );
    expect(syncedTxs).toHaveLength(1);
    expect(syncedTxs[0]?.reviewable).toBe(true);
    const catRes = await database.query<{ id: string; name: string }>(
      "SELECT id, name FROM company_expense_category WHERE company_id = $1 AND NOT archived ORDER BY id LIMIT 1",
      [company.id],
    );
    const cat = catRes.rows[0];
    await expenseStore(database, undefined, customRegistry).recordExpenses(owner, company.id, {
      category: cat?.id ?? "",
      categoryName: cat?.name ?? "",
      approvalId: randomUUID(),
      transactions: [
        {
          transactionId: syncedTxs[0]?.id ?? "",
          evidenceHash: syncedTxs[0]?.evidenceHash ?? "",
        },
      ],
    });
    await openingBalanceStore(database, customRegistry).saveOpeningBalance(owner, company.id, {
      accountKind: "wallet",
      walletId: syncedTxs[0]?.walletId,
      provider: "nordigen-test",
      account: "Nordigen EUR",
      currency: "EUR",
      asOfDate: "2026-04-01",
      amount: "300.00",
      operationId: randomUUID(),
    });
    const customBs = await balanceSheetStore(database, undefined, customRegistry).loadBalanceSheet(
      owner,
      company.id,
      "2026-04-30",
    );
    expect(customBs.issues).toEqual([]);
    expect(customBs.lines.find((l) => l.account === "cash")?.amount).toEqual({
      currency: "EUR",
      minorUnits: "25000",
    });

    // Migration 0041 slug CHECK constraint rejects invalid provider slugs
    await expect(
      database.query(
        `INSERT INTO bank_connection (
           id, company_id, connector_id, display_name, auth_kind, status,
           credentials_encrypted, credentials_iv, credentials_tag, created_by
         ) VALUES ($1,$2,$3,'Bad','token','active','enc','iv','tag',$4)`,
        [randomUUID(), company.id, "INVALID SLUG!", owner],
      ),
    ).rejects.toThrow();

    // Unconfigured enable-banking historical observation remains visible in default registry
    await seedSyncedRow({
      companyId: company.id,
      userId: owner,
      provider: "enable-banking",
      account: "ING NL",
      currency: "EUR",
      date: "2026-04-03",
      sourceId: "eb1",
      amountMinorUnits: "10000",
      description: "Historical OB",
      balanceMinorUnits: "10000",
      observedAtIso: "2026-04-04T08:00:00Z",
    });

    const walletsCustom = await statementStore(database, customRegistry).listWallets(
      owner,
      company.id,
    );
    const nordigen = walletsCustom.find((w) => w.provider === "nordigen-test");
    const eb = walletsCustom.find((w) => w.provider === "enable-banking");
    expect(nordigen).toMatchObject({
      account: "Nordigen EUR",
      currency: "EUR",
      latestBalance: { currency: "EUR", minorUnits: "25000" },
      latestBalanceSource: "api",
    });
    expect(eb).toMatchObject({
      account: "ING NL",
      currency: "EUR",
      latestBalance: { currency: "EUR", minorUnits: "10000" },
      latestBalanceSource: "api",
    });

    const openingsCustom = await openingBalanceStore(database, customRegistry).loadOpeningBalances(
      owner,
      company.id,
    );
    expect(openingsCustom.wallets.some((w) => w.provider === "nordigen-test")).toBe(true);
    expect(openingsCustom.wallets.some((w) => w.provider === "enable-banking")).toBe(true);
  }, 20_000);

  it("flags linked dormant/incomplete feeds and late opening balances on mixed wallets without concealing cash discrepancies", async () => {
    const csvRow = {
      id: "tx-csv",
      wallet_id: "wal_1",
      wallet_name: "Operating",
      provider: "csv",
      account: "Old CSV",
      row_number: 2,
      evidence: {
        rowNumber: 2,
        account: "Old CSV",
        transactionId: "csv_1",
        type: "CREDIT",
        completedDate: "2026-04-02",
        description: "Deposit",
        reference: "",
        amount: { currency: "GBP" as const, minorUnits: "10000" },
        paymentAmount: { currency: "GBP" as const, minorUnits: "10000" },
        originalAmount: { currency: "GBP" as const, minorUnits: "10000" },
        fee: { currency: "GBP" as const, minorUnits: "0" },
        balance: { currency: "GBP" as const, minorUnits: "10000" },
        exchangeRate: null,
      },
      evidence_hash: "h1",
      source_file_hash: "f1",
      imported_at: new Date("2026-04-02T12:00:00Z"),
      expense: null,
      advance: null,
      repayment: null,
      payment: null,
      treatment: null,
      stripePayout: null,
    };
    const linkedSynced = {
      wallet_id: "wal_1",
      provider: "starling",
      account: "Operating",
      currency: "GBP" as const,
      minor_units: "9000",
      observed_date: "2026-04-04",
      observed_at: new Date("2026-04-04T12:00:00Z"),
      unresolved_from_date: "2026-04-03",
    };

    const dormantIssues = new Set<
      "multiple-currencies" | "opening-balance" | "unreviewed" | "unsupported" | "statement-gap"
    >();
    checkStatementHistory([csvRow], dormantIssues, [], [linkedSynced]);
    expect(dormantIssues.has("statement-gap")).toBe(true);

    const valued = await cashValuation([csvRow], "2026-04-30", async () => [], "GBP", [
      linkedSynced,
    ]);
    expect(valued.wallets[0]?.amount).toEqual({ currency: "GBP", minorUnits: "9000" });

    // Late opening balance on a mixed synced+CSV wallet MUST flag opening-balance
    const lateIssues = new Set<
      "multiple-currencies" | "opening-balance" | "unreviewed" | "unsupported" | "statement-gap"
    >();
    checkStatementHistory(
      [
        {
          ...csvRow,
          id: "tx-sync-1",
          provider: "starling",
          evidence: {
            ...csvRow.evidence,
            completedDate: "2026-04-01",
            amount: { currency: "GBP", minorUnits: "8000" },
            paymentAmount: { currency: "GBP", minorUnits: "8000" },
            originalAmount: { currency: "GBP", minorUnits: "8000" },
            balance: { currency: "GBP", minorUnits: "0" },
            balanceMissing: true,
          },
        },
        {
          ...csvRow,
          id: "tx-csv-3",
          evidence: {
            ...csvRow.evidence,
            completedDate: "2026-04-03",
            amount: { currency: "GBP", minorUnits: "2000" },
            paymentAmount: { currency: "GBP", minorUnits: "2000" },
            originalAmount: { currency: "GBP", minorUnits: "2000" },
            balance: { currency: "GBP", minorUnits: "10000" },
          },
        },
      ],
      lateIssues,
      [
        {
          id: "ob-late",
          wallet_id: "wal_1",
          account_kind: "wallet",
          provider: "csv",
          account: "Old CSV",
          party_id: null,
          currency: "GBP",
          minor_units: "3000",
          as_of_date: "2026-04-02",
        },
      ],
    );
    expect(lateIssues.has("opening-balance")).toBe(true);
  });

  it("imports a semicolon-delimited European multi-currency CSV end-to-end into distinct currency wallets", async () => {
    const company = await companyStore(database).createCompany(owner, "Euro CSV Ltd");
    const statements = statementStore(database);
    const csvInput = [
      "Buchungstag;Verwendungszweck;Valuta;Betrag;Saldo",
      "01.04.2026;EU Kunde;EUR;1.200,50;1.200,50",
      "01.04.2026;CH Kunde;CHF;500,00;500,00",
      "02.04.2026;Serverkosten;EUR;200,50-;1.000,00",
    ].join("\n");

    const inspected = await statements.inspectCsv(owner, company.id, csvInput);
    expect(inspected.detectedDelimiter).toBe(";");
    expect(inspected.suggested.currencyColumn).toBe("Valuta");

    const mapping = {
      accountName: "Wise Euro",
      currency: "EUR" as const,
      currencyColumn: "Valuta",
      delimiter: "auto" as const,
      numberFormat: "auto" as const,
      dateColumn: "Buchungstag",
      dateFormat: "eu-dot" as const,
      descriptionColumn: "Verwendungszweck",
      amountMode: "signed" as const,
      amountColumn: "Betrag",
      balanceColumn: "Saldo",
    };
    const preview = await statements.previewGenericCsv(owner, company.id, csvInput, mapping);
    expect(preview.newCount).toBe(3);
    const imported = await statements.confirmGenericCsv(
      owner,
      company.id,
      csvInput,
      mapping,
      preview.fileHash,
    );
    expect(imported).toEqual({ importedCount: 3, duplicateCount: 0 });

    const wallets = await statements.listWallets(owner, company.id);
    expect(wallets).toHaveLength(2);
    expect(wallets.find((w) => w.currency === "EUR")).toMatchObject({
      account: "Wise Euro",
      rowCount: 2,
      latestBalance: { currency: "EUR", minorUnits: "100000" },
    });
    expect(wallets.find((w) => w.currency === "CHF")).toMatchObject({
      account: "Wise Euro",
      rowCount: 1,
      latestBalance: { currency: "CHF", minorUnits: "50000" },
    });
  });

  it("blocks multi-account overlapping imports, wallet splitting, stale opening deletions, stale API balances, bigint overflow, reserved registry keys, and routes custom OAuth callbacks", async () => {
    // M6: reserved importer identities and prototype keys are rejected by registry
    for (const reserved of ["csv", "revolut"]) {
      const badReg: BankConnectorRegistryMap = {
        [reserved]: syntheticBankConnector(reserved),
      };
      expect(() => syncedBankProvidersFromRegistry(badReg)).toThrow(/reserved/i);
    }
    expect(() => getBankConnector("toString", defaultBankConnectorRegistry)).toThrow();

    // H3: never-observed linked feed and unresolved boundary strictly after observed date flag issues
    const baseCsvRow = {
      id: "tx-csv-h3",
      wallet_id: "wal_h3",
      wallet_name: "Ops",
      provider: "csv",
      account: "CSV Ops",
      row_number: 2,
      evidence: {
        rowNumber: 2,
        account: "CSV Ops",
        transactionId: "csv_h3",
        type: "DEBIT",
        completedDate: "2026-04-02",
        description: "Fee",
        reference: "",
        amount: { currency: "GBP" as const, minorUnits: "-200" },
        paymentAmount: { currency: "GBP" as const, minorUnits: "-200" },
        originalAmount: { currency: "GBP" as const, minorUnits: "-200" },
        fee: { currency: "GBP" as const, minorUnits: "0" },
        balance: { currency: "GBP" as const, minorUnits: "-200" },
        exchangeRate: null,
      },
      evidence_hash: "hh3",
      source_file_hash: "fh3",
      imported_at: new Date("2026-04-02T10:00:00Z"),
      expense: null,
      advance: null,
      repayment: null,
      payment: null,
      treatment: null,
      stripePayout: null,
    };
    const neverObserved = {
      wallet_id: "wal_h3",
      provider: "starling",
      account: "Ops",
      currency: "GBP" as const,
      minor_units: null,
      observed_date: null,
      observed_at: null,
      unresolved_from_date: null,
    };
    const neverObsIssues = new Set<
      "multiple-currencies" | "opening-balance" | "unreviewed" | "unsupported" | "statement-gap"
    >();
    checkStatementHistory([baseCsvRow], neverObsIssues, [], [neverObserved]);
    expect(neverObsIssues.has("statement-gap")).toBe(true);
    const neverObsVal = await cashValuation([baseCsvRow], "2026-04-30", async () => [], "GBP", [
      neverObserved,
    ]);
    expect(neverObsVal.wallets[0]?.issue).toBe("missing-balance");
    expect(neverObsVal.total).toBeNull();

    const unresolvedAfterObs = {
      wallet_id: "wal_h3",
      provider: "starling",
      account: "Ops",
      currency: "GBP" as const,
      minor_units: "5000",
      observed_date: "2026-04-04",
      observed_at: new Date("2026-04-04T12:00:00Z"),
      unresolved_from_date: "2026-04-07",
    };
    const unresolvedVal = await cashValuation([baseCsvRow], "2026-04-30", async () => [], "GBP", [
      unresolvedAfterObs,
    ]);
    expect(unresolvedVal.wallets[0]?.issue).toBe("missing-balance");
    expect(unresolvedVal.total).toBeNull();

    // H2: single multi-account Revolut import overlapping across two accounts linked to one wallet fails atomically
    const revHeader =
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";
    const coOverlap = await companyStore(database).createCompany(
      owner,
      "Multi Account Overlap Ltd",
    );
    const stmts = statementStore(database);
    const wStore = walletStore(database);
    const janCsv = [
      revHeader,
      "2026-01-05,id-a1,CARD_PAYMENT,COMPLETED,Coffee,,Acct A,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,95.00,",
      "2026-01-10,id-b1,CARD_PAYMENT,COMPLETED,Tea,,Acct B,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,90.00,",
    ].join("\n");
    const janPrev = await stmts.preview(owner, coOverlap.id, janCsv);
    await stmts.confirm(owner, coOverlap.id, janCsv, janPrev.fileHash);
    const janWallets = await wStore.listWallets(owner, coOverlap.id);
    const walA = janWallets.find((w) => w.name === "Acct A");
    const walB = janWallets.find((w) => w.name === "Acct B");
    expect(walA && walB).toBeTruthy();
    await wStore.linkWalletSource(owner, coOverlap.id, {
      targetWalletId: walA?.id ?? "",
      provider: "revolut",
      accountName: "Acct B",
      currency: "GBP",
      expectedSourceWalletId: walB?.id,
    });
    const febOverlapCsv = [
      revHeader,
      "2026-02-05,id-dup,CARD_PAYMENT,COMPLETED,SaaS,,Acct A,GBP,-10.00,-10.00,GBP,-10.00,0.00,GBP,80.00,",
      "2026-02-05,id-dup,CARD_PAYMENT,COMPLETED,SaaS,,Acct B,GBP,-10.00,-10.00,GBP,-10.00,0.00,GBP,80.00,",
    ].join("\n");
    const febPrev = await stmts.preview(owner, coOverlap.id, febOverlapCsv);
    await expect(
      stmts.confirm(owner, coOverlap.id, febOverlapCsv, febPrev.fileHash),
    ).rejects.toMatchObject({ code: "conflict" });

    // M1: stale link request trying to split an already-merged multi-source wallet fails closed
    await seedSyncedRow({
      companyId: coOverlap.id,
      userId: owner,
      provider: "csv",
      account: "Acct C",
      currency: "GBP",
      date: "2026-03-05",
      sourceId: "c1",
      amountMinorUnits: "1000",
      description: "March",
    });
    const withC = await wStore.listWallets(owner, coOverlap.id);
    const walC = withC.find((w) => w.name === "Acct C");
    await expect(
      wStore.linkWalletSource(owner, coOverlap.id, {
        targetWalletId: walC?.id ?? "",
        provider: "revolut",
        accountName: "Acct A",
        currency: "GBP",
        expectedSourceWalletId: walA?.id,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // L2: renamed wallet name propagates consistently to transactions and report overview wallet series
    await wStore.renameWallet(owner, coOverlap.id, walA?.id ?? "", "Unified GBP Main");
    const renamedTxs = await stmts.listTransactions(owner, coOverlap.id);
    expect(renamedTxs.find((t) => t.account === "Acct A")?.walletName).toBe("Unified GBP Main");
    const overview = await reportingStore(database).loadReportOverview(owner, coOverlap.id, {
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(overview.wallets.some((w) => w.account === "Unified GBP Main")).toBe(true);

    // M2: moving a source with an opening balance bumps revision & snapshot version, blocking stale deletes
    const coMoveOb = await companyStore(database).createCompany(owner, "Move Opening Ltd");
    const openings = openingBalanceStore(database);
    await seedSyncedRow({
      companyId: coMoveOb.id,
      userId: owner,
      provider: "csv",
      account: "Src CSV",
      currency: "GBP",
      date: "2026-04-02",
      sourceId: "m2_csv",
      amountMinorUnits: "-100",
      description: "A",
    });
    await seedSyncedRow({
      companyId: coMoveOb.id,
      userId: owner,
      provider: "starling",
      account: "Tgt Feed",
      currency: "GBP",
      date: "2026-04-05",
      sourceId: "m2_feed",
      amountMinorUnits: "-100",
      description: "B",
      balanceMinorUnits: "9800",
    });
    const savedOb = await openings.saveOpeningBalance(owner, coMoveOb.id, {
      accountKind: "wallet",
      provider: "csv",
      account: "Src CSV",
      currency: "GBP",
      asOfDate: "2026-04-01",
      amount: "100.00",
      operationId: randomUUID(),
    });
    expect(savedOb.revision).toBe(1);
    const m2Wallets = await wStore.listWallets(owner, coMoveOb.id);
    const tgtFeed = m2Wallets.find((w) => w.name === "Tgt Feed");
    await wStore.linkWalletSource(owner, coMoveOb.id, {
      targetWalletId: tgtFeed?.id ?? "",
      provider: "csv",
      accountName: "Src CSV",
      currency: "GBP",
    });
    await expect(
      openings.deleteOpeningBalance(owner, coMoveOb.id, savedOb.id, savedOb.revision),
    ).rejects.toMatchObject({ code: "conflict" });

    // M3: missing-balance row dated Apr 3 imported AFTER Apr 4 API observation returns null latestBalance
    const coStale = await companyStore(database).createCompany(owner, "Stale Obs Ltd");
    await seedSyncedRow({
      companyId: coStale.id,
      userId: owner,
      provider: "starling",
      account: "Stale Feed",
      currency: "GBP",
      date: "2026-04-03",
      sourceId: "m3_late_import",
      amountMinorUnits: "-5000",
      description: "Delayed",
      balanceMinorUnits: "-5000",
      observedAtIso: "2026-04-04T09:00:00Z",
    });
    // Simulate observation on Apr 4 with transaction imported later on Apr 5
    await database.query(
      `UPDATE bank_account_balance_observation
       SET observed_date = '2026-04-04'::date, observed_at = '2026-04-04T09:00:00Z'::timestamptz
       WHERE company_id = $1`,
      [coStale.id],
    );
    await database.query(
      `UPDATE statement_transaction
       SET imported_at = '2026-04-05T12:00:00Z'::timestamptz
       WHERE company_id = $1`,
      [coStale.id],
    );
    const staleWallets = await stmts.listWallets(owner, coStale.id);
    expect(staleWallets[0]?.latestBalance).toBeNull();

    // M4: large arbitrary-precision JPY CSV (> Postgres bigint max) loads cleanly in opening balances
    const coBig = await companyStore(database).createCompany(owner, "Big JPY Ltd");
    const bigJpyCsv = [
      "Date,Description,Amount,Balance",
      "2026-04-01,Huge Wire,9223372036854775808,9223372036854775808",
    ].join("\n");
    const bigMap = {
      accountName: "JPY Huge",
      currency: "JPY" as const,
      dateColumn: "Date",
      dateFormat: "iso" as const,
      descriptionColumn: "Description",
      amountMode: "signed" as const,
      amountColumn: "Amount",
      balanceColumn: "Balance",
    };
    const bigPrev = await stmts.previewGenericCsv(owner, coBig.id, bigJpyCsv, bigMap);
    await stmts.confirmGenericCsv(owner, coBig.id, bigJpyCsv, bigMap, bigPrev.fileHash);
    const bigOpenings = await openings.loadOpeningBalances(owner, coBig.id);
    expect(bigOpenings.wallets[0]?.impliedOpening).toEqual({ currency: "JPY", minorUnits: "0" });
  }, 20_000);

  it("routes custom OAuth callbacks through VAT Return and Accountant Pack", async () => {
    const coOAuth = await companyStore(database).createCompany(owner, "Custom OAuth Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    await database.query(
      "UPDATE company SET vat_registered = true, vat_effective_from = '2026-01-01'::date WHERE id = $1",
      [coOAuth.id],
    );
    const customOAuth: OAuthBankTransactionConnector = {
      descriptor: {
        id: "custom-ob",
        name: "Custom OB",
        authKind: "oauth",
        dataKind: "bank-transactions",
        available: true,
        setupHint: "Custom OAuth",
        docsUrl: "/docs/bank-sync",
      },
      authKind: "oauth",
      dataKind: "bank-transactions",
      statementProvider: "custom-ob",
      isConfigured: () => true,
      async listInstitutions() {
        return [
          {
            id: "inst-1",
            name: "Demo Bank",
            countryCode: "GB",
            psuTypes: ["business"],
          },
        ];
      },
      async startAuthorization(input) {
        return {
          authUrl: `https://bank.example.test/auth?state=${encodeURIComponent(input.state)}&redirect=${encodeURIComponent(input.redirectUrl)}`,
          state: input.state,
        };
      },
      async completeAuthorization() {
        return {
          displayName: "Demo Bank",
          principalId: "demo-principal",
          credentials: { sessionId: "sess-1" },
          consentExpiresAt: "2026-07-01T00:00:00Z",
          accounts: [
            {
              externalAccountId: "ext-ob-1",
              accountName: "Custom OB GBP",
              currency: "GBP",
              latestBalanceMinorUnits: -5000n,
              latestBalanceDate: "2026-04-04",
              latestBalanceAt: "2026-04-04T12:00:00Z",
            },
          ],
        };
      },
      async syncAccount() {
        return {
          transactions: [
            {
              externalId: "ob-tx-1",
              completedDate: "2026-04-03",
              bookedAt: "2026-04-03T10:00:00Z",
              amount: { currency: "GBP", minorUnits: -5000n },
              description: "Unreviewed Custom OB Debit",
              reference: "OB-1",
            },
          ],
          latestBalanceMinorUnits: -5000n,
          latestBalanceDate: "2026-04-04",
          latestBalanceAt: "2026-04-04T12:00:00Z",
        };
      },
    };
    const oauthRegistry: BankConnectorRegistryMap = {
      ...defaultBankConnectorRegistry,
      "custom-ob": customOAuth,
    };
    const oauthSync = bankSyncStore(database, {
      registry: oauthRegistry,
      encryptionSecret: "b".repeat(64),
      appBaseUrl: "http://localhost:3000",
      now: () => new Date("2026-04-04T12:00:00Z"),
    });
    const started = await oauthSync.startOAuthConnection(owner, coOAuth.id, {
      connectorId: "custom-ob",
      institutionId: "inst-1",
      countryCode: "GB",
      psuType: "business",
      initialSyncDays: 30,
    });
    const startedUrl = new URL(started.authUrl);
    expect(startedUrl.searchParams.get("redirect")).toBe(
      "http://localhost:3000/app/api/bank-sync/callback/custom-ob",
    );
    const oauthState = startedUrl.searchParams.get("state") ?? "";

    // Unknown connector slug returns 404
    const unknownRes = await handleBankOAuthCallback(
      new Request("http://localhost:3000/app/api/bank-sync/callback/nope?code=c&state=s"),
      "nope",
      {
        getUser: async () => ({ id: owner }),
        abortOAuthState: (u, id, s) => oauthSync.abortOAuthState(u, id, s),
        completeOAuthCallback: (u, id, i) => oauthSync.completeOAuthCallback(u, id, i),
        registry: oauthRegistry,
      },
    );
    expect(unknownRes).toMatchObject({ kind: "json", status: 404 });

    // Custom OAuth callback completes, syncs transaction, and surfaces in VAT Return + Accountant Pack
    const cbRes = await handleBankOAuthCallback(
      new Request(
        `http://localhost:3000/app/api/bank-sync/callback/custom-ob?code=auth-code&state=${encodeURIComponent(oauthState)}`,
      ),
      "custom-ob",
      {
        getUser: async () => ({ id: owner }),
        abortOAuthState: (u, id, s) => oauthSync.abortOAuthState(u, id, s),
        completeOAuthCallback: (u, id, i) => oauthSync.completeOAuthCallback(u, id, i),
        registry: oauthRegistry,
      },
    );
    expect(cbRes.kind).toBe("redirect");
    if (cbRes.kind === "redirect") {
      expect(cbRes.location).toContain("oauth_status=succeeded");
      expect(cbRes.location).toContain("imported=1");
    }

    const vatView = await vatReturnStore(
      database,
      undefined,
      undefined,
      oauthRegistry,
    ).loadUkVatReturn(owner, coOAuth.id, { from: "2026-04-01", to: "2026-04-30" });
    expect(vatView.pendingReviewCount).toBe(1);

    const pack = await accountantPackStore(
      database,
      undefined,
      null,
      oauthRegistry,
    ).exportAccountantPack(owner, coOAuth.id, { from: "2026-04-01", to: "2026-04-30" });
    const entries = unzipSync(pack.bytes);
    const readme = strFromU8(entries["README.txt"] ?? new Uint8Array());
    const cashCsv = strFromU8(entries["cash-valuation.csv"] ?? new Uint8Array());
    expect(readme).toContain("Unreviewed transactions");
    expect(cashCsv).toContain("-50.00");
    expect(cashCsv).not.toContain("missing-balance");
  }, 20_000);

  it("preserves historical unobserved replacement feed coverage even after later disconnection or account removal", async () => {
    const coReplace = await companyStore(database).createCompany(owner, "Replacement Feed Ltd");
    const oldConnId = randomUUID();
    const oldAccId = randomUUID();
    const newConnId = randomUUID();
    const newAccId = randomUUID();
    await database.query(
      `INSERT INTO bank_connection (
         id, company_id, connector_id, display_name, auth_kind, status,
         credentials_encrypted, credentials_iv, credentials_tag, disconnected_at, created_by
       ) VALUES
         ($1,$3,'starling','Old Starling','token','disconnected',NULL,NULL,NULL,'2026-01-31T23:59:00Z'::timestamptz,$4),
         ($2,$3,'enable-banking','New OB','oauth','active','enc','iv','tag',NULL,$4)`,
      [oldConnId, newConnId, coReplace.id, owner],
    );
    await database.query(
      `INSERT INTO bank_connection_account (
         id, connection_id, company_id, external_account_id, account_name, currency, created_at
       ) VALUES
         ($1,$3,$5,'ext-old','Old Feed','GBP','2026-01-01T00:00:00Z'::timestamptz),
         ($2,$4,$5,'ext-new','New Feed','GBP','2026-02-01T00:00:00Z'::timestamptz)`,
      [oldAccId, newAccId, oldConnId, newConnId, coReplace.id],
    );
    await database.query(
      `INSERT INTO bank_account_balance_observation (
         id, company_id, account_id, provider, account_name, currency, balance_minor_units, observed_date, observed_at
       ) VALUES
         ($1,$3,$4,'starling','Old Feed','GBP',5000,'2026-01-14'::date,'2026-01-14T23:00:00Z'::timestamptz),
         ($2,$3,$5,'enable-banking','New Feed','GBP',5000,'2026-03-01'::date,'2026-03-01T12:00:00Z'::timestamptz)`,
      [randomUUID(), randomUUID(), coReplace.id, oldAccId, newAccId],
    );
    const sharedWalId = `wal_${randomUUID().slice(0, 16)}`;
    await database.query(
      "INSERT INTO wallet (id, company_id, name, currency) VALUES ($1,$2,'Operating GBP','GBP')",
      [sharedWalId, coReplace.id],
    );
    await database.query(
      `INSERT INTO wallet_source (company_id, wallet_id, provider, account_name, currency)
       VALUES
         ($1,$2,'starling','Old Feed','GBP'),
         ($1,$2,'enable-banking','New Feed','GBP')`,
      [coReplace.id, sharedWalId],
    );

    const beforeDisconnect = await balanceSheetStore(database).loadBalanceSheet(
      owner,
      coReplace.id,
      "2026-02-28",
    );
    expect(beforeDisconnect.issues).toContain("statement-gap");
    expect(beforeDisconnect.cashValuation?.total).toBeNull();
    expect(beforeDisconnect.cashValuation?.missingCount).toBe(1);

    // Disconnecting the replacement feed on 10 March must NOT rewrite the 28 February historical report
    await database.query(
      `UPDATE bank_connection
       SET status = 'disconnected',
           credentials_encrypted = NULL,
           credentials_iv = NULL,
           credentials_tag = NULL,
           disconnected_at = '2026-03-10T10:00:00Z'::timestamptz
       WHERE id = $1`,
      [newConnId],
    );
    const afterDisconnect = await balanceSheetStore(database).loadBalanceSheet(
      owner,
      coReplace.id,
      "2026-02-28",
    );
    expect(afterDisconnect.issues).toContain("statement-gap");
    expect(afterDisconnect.cashValuation?.total).toBeNull();
    expect(afterDisconnect.cashValuation?.missingCount).toBe(1);

    // Removing the account on 10 March must also preserve 28 February historical coverage
    await database.query(
      `UPDATE bank_connection
       SET status = 'active',
           credentials_encrypted = 'enc',
           credentials_iv = 'iv',
           credentials_tag = 'tag',
           disconnected_at = NULL
       WHERE id = $1`,
      [newConnId],
    );
    await database.query(
      `UPDATE bank_connection_account
       SET removed_at = '2026-03-10T10:00:00Z'::timestamptz
       WHERE id = $1`,
      [newAccId],
    );
    const afterRemoval = await balanceSheetStore(database).loadBalanceSheet(
      owner,
      coReplace.id,
      "2026-02-28",
    );
    expect(afterRemoval.issues).toContain("statement-gap");
    expect(afterRemoval.cashValuation?.total).toBeNull();
    expect(afterRemoval.cashValuation?.missingCount).toBe(1);
  });

  it("preserves historical eligibility inside a removal interval even after later account rediscovery", async () => {
    const coRediscover = await companyStore(database).createCompany(owner, "Rediscovery Gap Ltd");
    const oldConnId = randomUUID();
    const oldAccId = randomUUID();
    const newConnId = randomUUID();
    const newAccId = randomUUID();
    await database.query(
      `INSERT INTO bank_connection (
         id, company_id, connector_id, display_name, auth_kind, status,
         credentials_encrypted, credentials_iv, credentials_tag, disconnected_at, created_by
       ) VALUES
         ($1,$3,'starling','Old Feed','token','disconnected',NULL,NULL,NULL,'2026-01-31T23:59:00Z'::timestamptz,$4),
         ($2,$3,'enable-banking','New Feed','oauth','active','enc','iv','tag',NULL,$4)`,
      [oldConnId, newConnId, coRediscover.id, owner],
    );
    await database.query(
      `INSERT INTO bank_connection_account (
         id, connection_id, company_id, external_account_id, account_name, currency, created_at, last_discovered_at
       ) VALUES
         ($1,$3,$5,'ext-old','Old Feed','GBP','2026-01-01T00:00:00Z'::timestamptz,'2026-01-01T00:00:00Z'::timestamptz),
         ($2,$4,$5,'ext-new','New Feed','GBP','2026-02-01T00:00:00Z'::timestamptz,'2026-02-01T00:00:00Z'::timestamptz)`,
      [oldAccId, newAccId, oldConnId, newConnId, coRediscover.id],
    );
    await database.query(
      `INSERT INTO bank_account_balance_observation (
         id, company_id, account_id, provider, account_name, currency, balance_minor_units, observed_date, observed_at
       ) VALUES ($1,$2,$3,'starling','Old Feed','GBP',5000,'2026-01-14'::date,'2026-01-14T23:00:00Z'::timestamptz)`,
      [randomUUID(), coRediscover.id, oldAccId],
    );
    const sharedWalId = `wal_${randomUUID().slice(0, 16)}`;
    await database.query(
      "INSERT INTO wallet (id, company_id, name, currency) VALUES ($1,$2,'Operating GBP','GBP')",
      [sharedWalId, coRediscover.id],
    );
    await database.query(
      `INSERT INTO wallet_source (company_id, wallet_id, provider, account_name, currency)
       VALUES
         ($1,$2,'starling','Old Feed','GBP'),
         ($1,$2,'enable-banking','New Feed','GBP')`,
      [coRediscover.id, sharedWalId],
    );

    // Remove the replacement account on 10 March without an observation
    await database.query(
      `UPDATE bank_connection_account
       SET removed_at = '2026-03-10T10:00:00Z'::timestamptz
       WHERE id = $1`,
      [newAccId],
    );
    const marchBeforeRediscovery = await balanceSheetStore(database).loadBalanceSheet(
      owner,
      coRediscover.id,
      "2026-03-31",
    );
    expect(marchBeforeRediscovery.cashValuation?.total).toEqual({
      currency: "GBP",
      minorUnits: "5000",
    });
    expect(marchBeforeRediscovery.cashValuation?.missingCount).toBe(0);

    // Rediscover the replacement account on 2 April and record its first observation on 2 April
    await database.query(
      `UPDATE bank_connection_account
       SET removed_at = NULL,
           last_discovered_at = '2026-04-02T10:00:00Z'::timestamptz
       WHERE id = $1`,
      [newAccId],
    );
    await database.query(
      `INSERT INTO bank_account_balance_observation (
         id, company_id, account_id, provider, account_name, currency, balance_minor_units, observed_date, observed_at
       ) VALUES ($1,$2,$3,'enable-banking','New Feed','GBP',5000,'2026-04-02'::date,'2026-04-02T10:00:00Z'::timestamptz)`,
      [randomUUID(), coRediscover.id, newAccId],
    );

    // 31 March report inside the removal interval must remain identical after rediscovery
    const marchAfterRediscovery = await balanceSheetStore(database).loadBalanceSheet(
      owner,
      coRediscover.id,
      "2026-03-31",
    );
    expect(marchAfterRediscovery.cashValuation?.total).toEqual({
      currency: "GBP",
      minorUnits: "5000",
    });
    expect(marchAfterRediscovery.cashValuation?.missingCount).toBe(0);

    // 28 February report during the initial active interval must still surface the missing observation
    const febAfterRediscovery = await balanceSheetStore(database).loadBalanceSheet(
      owner,
      coRediscover.id,
      "2026-02-28",
    );
    expect(febAfterRediscovery.issues).toContain("statement-gap");
    expect(febAfterRediscovery.cashValuation?.total).toBeNull();
    expect(febAfterRediscovery.cashValuation?.missingCount).toBe(1);
  });

  it("fails cash valuation when a later linked unresolved boundary follows the selected balance despite an earlier unresolved boundary", async () => {
    const coMulti = await companyStore(database).createCompany(owner, "Multi Unresolved Ltd");
    const oldConnId = randomUUID();
    const oldAccId = randomUUID();
    const newConnId = randomUUID();
    const newAccId = randomUUID();
    await database.query(
      `INSERT INTO bank_connection (
         id, company_id, connector_id, display_name, auth_kind, status,
         credentials_encrypted, credentials_iv, credentials_tag, disconnected_at, created_by
       ) VALUES
         ($1,$3,'starling','Old Feed','token','disconnected',NULL,NULL,NULL,'2026-02-01T00:00:00Z'::timestamptz,$4),
         ($2,$3,'enable-banking','New Feed','oauth','active','enc','iv','tag',NULL,$4)`,
      [oldConnId, newConnId, coMulti.id, owner],
    );
    await database.query(
      `INSERT INTO bank_connection_account (
         id, connection_id, company_id, external_account_id, account_name, currency, unresolved_from_date, created_at
       ) VALUES
         ($1,$3,$5,'ext-old','Old Feed','GBP','2026-01-15'::date,'2026-01-01T00:00:00Z'::timestamptz),
         ($2,$4,$5,'ext-new','New Feed','GBP','2026-03-02'::date,'2026-02-01T00:00:00Z'::timestamptz)`,
      [oldAccId, newAccId, oldConnId, newConnId, coMulti.id],
    );
    await database.query(
      `INSERT INTO bank_account_balance_observation (
         id, company_id, account_id, provider, account_name, currency, balance_minor_units, observed_date, observed_at
       ) VALUES ($1,$2,$3,'enable-banking','New Feed','GBP',5000,'2026-03-01'::date,'2026-03-01T12:00:00Z'::timestamptz)`,
      [randomUUID(), coMulti.id, newAccId],
    );
    const sharedWalId = `wal_${randomUUID().slice(0, 16)}`;
    await database.query(
      "INSERT INTO wallet (id, company_id, name, currency) VALUES ($1,$2,'Unified GBP','GBP')",
      [sharedWalId, coMulti.id],
    );
    await database.query(
      `INSERT INTO wallet_source (company_id, wallet_id, provider, account_name, currency)
       VALUES
         ($1,$2,'starling','Old Feed','GBP'),
         ($1,$2,'enable-banking','New Feed','GBP')`,
      [coMulti.id, sharedWalId],
    );

    const bs = await balanceSheetStore(database).loadBalanceSheet(owner, coMulti.id, "2026-03-03");
    expect(bs.issues).toContain("statement-gap");
    expect(bs.cashValuation?.total).toBeNull();
    expect(bs.cashValuation?.missingCount).toBe(1);
    expect(bs.cashValuation?.wallets[0]?.issue).toBe("missing-balance");
  });

  it("rejects incremental CSV import interleaving across linked sources", async () => {
    const revHeader =
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";
    const stmts = statementStore(database);
    const wStore = walletStore(database);
    const coInterleave = await companyStore(database).createCompany(owner, "Interleave Guard Ltd");
    const a1 = [
      revHeader,
      "2026-01-05,a-jan5,CARD_PAYMENT,COMPLETED,Coffee,,Account A,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,95.00,",
    ].join("\n");
    const b1 = [
      revHeader,
      "2026-01-10,b-jan10,CARD_PAYMENT,COMPLETED,Tea,,Account B,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,90.00,",
    ].join("\n");
    await stmts.confirm(
      owner,
      coInterleave.id,
      a1,
      (await stmts.preview(owner, coInterleave.id, a1)).fileHash,
    );
    await stmts.confirm(
      owner,
      coInterleave.id,
      b1,
      (await stmts.preview(owner, coInterleave.id, b1)).fileHash,
    );
    const interWallets = await wStore.listWallets(owner, coInterleave.id);
    const interA = interWallets.find((w) => w.name === "Account A");
    const interB = interWallets.find((w) => w.name === "Account B");
    await wStore.linkWalletSource(owner, coInterleave.id, {
      targetWalletId: interA?.id ?? "",
      provider: "revolut",
      accountName: "Account B",
      currency: "GBP",
      expectedSourceWalletId: interB?.id,
    });
    const a2 = [
      revHeader,
      "2026-01-15,a-jan15,CARD_PAYMENT,COMPLETED,Lunch,,Account A,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,85.00,",
    ].join("\n");
    const a2Prev = await stmts.preview(owner, coInterleave.id, a2);
    await expect(stmts.confirm(owner, coInterleave.id, a2, a2Prev.fileHash)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("rejects incremental live-sync interleaving across linked sources", async () => {
    const wStore = walletStore(database);
    const coLiveInterleave = await companyStore(database).createCompany(
      owner,
      "Live Sync Interleave Ltd",
    );
    await seedSyncedRow({
      companyId: coLiveInterleave.id,
      userId: owner,
      provider: "starling",
      account: "Feed A",
      currency: "GBP",
      date: "2026-02-01",
      sourceId: "live-a-1",
      amountMinorUnits: "-1000",
      description: "A Feb 1",
    });
    await seedSyncedRow({
      companyId: coLiveInterleave.id,
      userId: owner,
      provider: "enable-banking",
      account: "Feed B",
      currency: "GBP",
      date: "2026-02-05",
      sourceId: "live-b-1",
      amountMinorUnits: "-1000",
      description: "B Feb 5",
    });
    const liveWallets = await wStore.listWallets(owner, coLiveInterleave.id);
    const liveA = liveWallets.find((w) => w.name === "Feed A");
    const liveB = liveWallets.find((w) => w.name === "Feed B");
    await wStore.linkWalletSource(owner, coLiveInterleave.id, {
      targetWalletId: liveA?.id ?? "",
      provider: "enable-banking",
      accountName: "Feed B",
      currency: "GBP",
      expectedSourceWalletId: liveB?.id,
    });
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [coLiveInterleave.id]);
      await expect(
        ingestBankTransactions(client, {
          companyId: coLiveInterleave.id,
          actorUserId: owner,
          actorRole: "owner",
          provider: "starling",
          accountName: "Feed A",
          currency: "GBP",
          syncBatchKey: "batch-interleave",
          importedAt: new Date("2026-02-11T10:00:00Z"),
          transactions: [
            {
              externalId: "live-a-2",
              completedDate: "2026-02-10",
              bookedAt: "2026-02-10T10:00:00Z",
              amount: { currency: "GBP", minorUnits: -2000n },
              description: "A Feb 10 interleaving B Feb 5",
              reference: "A-2",
              balanceAfter: null,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("serialises concurrent linkWalletSource and overlapping CSV import with a domain conflict and consistent persisted state", async () => {
    const revHeader =
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";
    const stmts = statementStore(database);
    const wStore = walletStore(database);
    const coRace = await companyStore(database).createCompany(owner, "Concurrent Link Import Ltd");
    const raceA = [
      revHeader,
      "2026-03-01,ra1,CARD_PAYMENT,COMPLETED,Item A,,Race A,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,95.00,",
    ].join("\n");
    const raceB = [
      revHeader,
      "2026-03-10,rb1,CARD_PAYMENT,COMPLETED,Item B,,Race B,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,90.00,",
    ].join("\n");
    await stmts.confirm(
      owner,
      coRace.id,
      raceA,
      (await stmts.preview(owner, coRace.id, raceA)).fileHash,
    );
    await stmts.confirm(
      owner,
      coRace.id,
      raceB,
      (await stmts.preview(owner, coRace.id, raceB)).fileHash,
    );
    const raceWallets = await wStore.listWallets(owner, coRace.id);
    const walRaceA = raceWallets.find((w) => w.name === "Race A");
    const walRaceB = raceWallets.find((w) => w.name === "Race B");
    const overlappingImport = [
      revHeader,
      "2026-03-15,ra2,CARD_PAYMENT,COMPLETED,Item A2,,Race A,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,90.00,",
    ].join("\n");
    const overlapPrev = await stmts.preview(owner, coRace.id, overlappingImport);
    const [linkOutcome, importOutcome] = await Promise.allSettled([
      wStore.linkWalletSource(owner, coRace.id, {
        targetWalletId: walRaceA?.id ?? "",
        provider: "revolut",
        accountName: "Race B",
        currency: "GBP",
        expectedSourceWalletId: walRaceB?.id,
      }),
      stmts.confirm(owner, coRace.id, overlappingImport, overlapPrev.fileHash),
    ]);

    const txRows = await stmts.listTransactions(owner, coRace.id);
    const finalWallets = await wStore.listWallets(owner, coRace.id);
    const txWalletMap = Object.fromEntries(txRows.map((row) => [row.transactionId, row.walletId]));
    const walletSourcesMap = Object.fromEntries(
      finalWallets.map((w) => [w.id, w.sources.map((s) => s.accountName).sort()]),
    );
    if (linkOutcome.status === "fulfilled") {
      expect(importOutcome.status).toBe("rejected");
      if (importOutcome.status === "rejected") {
        expect(importOutcome.reason).toMatchObject({ code: "conflict" });
      }
      expect(txWalletMap).toEqual({
        ra1: walRaceA?.id,
        rb1: walRaceA?.id,
      });
      expect(walletSourcesMap).toEqual({
        [walRaceA?.id ?? ""]: ["Race A", "Race B"],
      });
    } else {
      expect(linkOutcome.reason).toMatchObject({ code: "conflict" });
      expect(importOutcome.status).toBe("fulfilled");
      expect(txWalletMap).toEqual({
        ra1: walRaceA?.id,
        ra2: walRaceA?.id,
        rb1: walRaceB?.id,
      });
      expect(walletSourcesMap).toEqual({
        [walRaceA?.id ?? ""]: ["Race A"],
        [walRaceB?.id ?? ""]: ["Race B"],
      });
    }
  });

  it("preserves distinct durable walletIds in Report Overview when distinct wallets share the same display name", async () => {
    const revHeader =
      "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";
    const stmts = statementStore(database);
    const wStore = walletStore(database);
    const coDupName = await companyStore(database).createCompany(owner, "Duplicate Name Ltd");
    const dupCsv = [
      revHeader,
      "2026-01-05,d1,CARD_PAYMENT,COMPLETED,Coffee,,First GBP,GBP,-5.00,-5.00,GBP,-5.00,0.00,GBP,95.00,",
      "2026-01-05,d2,CARD_PAYMENT,COMPLETED,Tea,,Second GBP,GBP,-10.00,-10.00,GBP,-10.00,0.00,GBP,90.00,",
    ].join("\n");
    await stmts.confirm(
      owner,
      coDupName.id,
      dupCsv,
      (await stmts.preview(owner, coDupName.id, dupCsv)).fileHash,
    );
    const dupWallets = await wStore.listWallets(owner, coDupName.id);
    expect(dupWallets).toHaveLength(2);
    for (const w of dupWallets) {
      await wStore.renameWallet(owner, coDupName.id, w.id, "Main");
    }
    const dupOverview = await reportingStore(database).loadReportOverview(owner, coDupName.id, {
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(dupOverview.wallets).toHaveLength(2);
    expect(new Set(dupOverview.wallets.map((w) => w.walletId)).size).toBe(2);
    expect(dupOverview.wallets.every((w) => w.account === "Main")).toBe(true);
  });

  it("upgrades pre-0041 databases cleanly when legacy opening balances carry non-slug provider labels", async () => {
    const upgradeSchema = `wallets_upgrade_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${upgradeSchema}`);
    const upgradeDb = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${upgradeSchema}`,
    });
    try {
      const migrationsDir = new URL("../../migrations/", import.meta.url);
      const files = (await readdir(migrationsDir))
        .filter((f) => f.endsWith(".sql") && f < "0041-")
        .sort();
      const conn = await upgradeDb.connect();
      try {
        await conn.query("BEGIN");
        await conn.query(
          `CREATE TABLE IF NOT EXISTS ambial_migration (
            name text PRIMARY KEY, checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
          )`,
        );
        for (const file of files) {
          const sql = await readFile(new URL(file, migrationsDir), "utf8");
          const checksum = createHash("sha256").update(sql).digest("hex");
          await conn.query(sql);
          await conn.query("INSERT INTO ambial_migration (name, checksum) VALUES ($1, $2)", [
            file,
            checksum,
          ]);
        }
        await conn.query("COMMIT");
      } catch (err) {
        await conn.query("ROLLBACK");
        throw err;
      } finally {
        conn.release();
      }

      const legacyUser = randomUUID();
      const legacyCompany = randomUUID();
      const legacyOpeningId = randomUUID();
      const legacyOpId = randomUUID();
      const csvOpeningId = randomUUID();
      const csvOpId = randomUUID();
      await upgradeDb.query(
        'INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)',
        [legacyUser, "Legacy Owner", `legacy-${legacyUser}@example.test`],
      );
      await upgradeDb.query("INSERT INTO company (id, name) VALUES ($1, 'Legacy Co')", [
        legacyCompany,
      ]);
      await upgradeDb.query(
        "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
        [legacyCompany, legacyUser],
      );
      // 1. Pre-0041 opening balance with legacy non-slug provider label + completed operation receipt
      await upgradeDb.query(
        `INSERT INTO company_opening_balance (
           id, company_id, account_kind, provider, account, currency, minor_units, as_of_date, recorded_by
         ) VALUES ($1, $2, 'wallet', 'Bank A', 'Legacy Main', 'GBP', 50000, '2026-01-01'::date, $3)`,
        [legacyOpeningId, legacyCompany, legacyUser],
      );
      await upgradeDb.query(
        `INSERT INTO company_opening_balance_operation (
           company_id, recorded_by, operation_id, request_fingerprint, balance_id, resulting_revision, snapshot_version
         ) VALUES ($1, $2, $3, $4::jsonb, $5, 1, 1)`,
        [
          legacyCompany,
          legacyUser,
          legacyOpId,
          JSON.stringify({
            accountKind: "wallet",
            provider: "Bank A",
            account: "Legacy Main",
            currency: "GBP",
            minorUnits: "50000",
            asOfDate: "2026-01-01",
            expectedId: null,
            expectedRevision: null,
          }),
          legacyOpeningId,
        ],
      );
      // 2. Pre-0041 ordinary CSV opening balance + completed operation receipt (old provider/account fingerprint)
      await upgradeDb.query(
        `INSERT INTO company_opening_balance (
           id, company_id, account_kind, provider, account, currency, minor_units, as_of_date, recorded_by
         ) VALUES ($1, $2, 'wallet', 'csv', 'Operating', 'GBP', 25000, '2026-01-01'::date, $3)`,
        [csvOpeningId, legacyCompany, legacyUser],
      );
      await upgradeDb.query(
        `INSERT INTO company_opening_balance_operation (
           company_id, recorded_by, operation_id, request_fingerprint, balance_id, resulting_revision, snapshot_version
         ) VALUES ($1, $2, $3, $4::jsonb, $5, 1, 2)`,
        [
          legacyCompany,
          legacyUser,
          csvOpId,
          JSON.stringify({
            accountKind: "wallet",
            provider: "csv",
            account: "Operating",
            currency: "GBP",
            minorUnits: "25000",
            asOfDate: "2026-01-01",
            expectedId: null,
            expectedRevision: null,
          }),
          csvOpeningId,
        ],
      );

      // Applying migration 0041 must succeed without violating wallet_source_provider_check
      await migrate(upgradeDb);

      const obStore = openingBalanceStore(upgradeDb);
      const loaded = await obStore.loadOpeningBalances(legacyUser, legacyCompany);
      expect(loaded.balances).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: legacyOpeningId,
            accountKind: "wallet",
            provider: "Bank A",
            account: "Legacy Main",
            currency: "GBP",
            amount: { currency: "GBP", minorUnits: "50000" },
            revision: 1,
          }),
          expect.objectContaining({
            id: csvOpeningId,
            walletId: expect.any(String),
            accountKind: "wallet",
            provider: "csv",
            account: "Operating",
            currency: "GBP",
            amount: { currency: "GBP", minorUnits: "25000" },
            revision: 1,
          }),
        ]),
      );
      // Preserved pre-0041 opening balances without statement/feed history must still appear in
      // loadOpeningBalances().wallets so Settings renders editable and removable rows for them.
      expect(loaded.wallets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            provider: "Bank A",
            account: "Legacy Main",
            currency: "GBP",
            earliestDate: "2026-01-01",
            impliedOpening: null,
          }),
          expect.objectContaining({
            walletId: expect.any(String),
            provider: "csv",
            account: "Operating",
            currency: "GBP",
            earliestDate: "2026-01-01",
            impliedOpening: null,
          }),
        ]),
      );
      expect(loaded.wallets.find((w) => w.provider === "Bank A")?.walletId).toBeUndefined();

      // Pre-0041 identical retry for ordinary `csv` provider must succeed post-0041
      const replayedCsv = await obStore.saveOpeningBalance(legacyUser, legacyCompany, {
        accountKind: "wallet",
        provider: "csv",
        account: "Operating",
        currency: "GBP",
        asOfDate: "2026-01-01",
        amount: "250.00",
        operationId: csvOpId,
      });
      expect(replayedCsv).toMatchObject({
        id: csvOpeningId,
        revision: 1,
        amount: { currency: "GBP", minorUnits: "25000" },
      });

      // Pre-0041 retry with mutated amount must still fail closed with conflict
      await expect(
        obStore.saveOpeningBalance(legacyUser, legacyCompany, {
          accountKind: "wallet",
          provider: "csv",
          account: "Operating",
          currency: "GBP",
          asOfDate: "2026-01-01",
          amount: "999.00",
          operationId: csvOpId,
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      // Pre-0041 identical retry for legacy non-slug provider must succeed post-0041
      const replayedLegacy = await obStore.saveOpeningBalance(legacyUser, legacyCompany, {
        accountKind: "wallet",
        provider: "Bank A",
        account: "Legacy Main",
        currency: "GBP",
        asOfDate: "2026-01-01",
        amount: "500.00",
        operationId: legacyOpId,
      });
      expect(replayedLegacy).toMatchObject({
        id: legacyOpeningId,
        provider: "Bank A",
        revision: 1,
      });

      // Correcting a preserved legacy non-slug opening balance using its returned ID and revision must succeed
      const correctionOpId = randomUUID();
      const correctedLegacy = await obStore.saveOpeningBalance(legacyUser, legacyCompany, {
        accountKind: "wallet",
        provider: "Bank A",
        account: "Legacy Main",
        currency: "GBP",
        asOfDate: "2026-01-01",
        amount: "650.00",
        expectedId: legacyOpeningId,
        expectedRevision: 1,
        operationId: correctionOpId,
      });
      expect(correctedLegacy).toMatchObject({
        id: legacyOpeningId,
        provider: "Bank A",
        account: "Legacy Main",
        amount: { currency: "GBP", minorUnits: "65000" },
        revision: 2,
      });

      // Brand-new opening balance with invalid non-slug provider must still be rejected
      await expect(
        obStore.saveOpeningBalance(legacyUser, legacyCompany, {
          accountKind: "wallet",
          provider: "Bank B",
          account: "New Invalid",
          currency: "GBP",
          asOfDate: "2026-01-01",
          amount: "100.00",
          operationId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "validation" });
    } finally {
      await upgradeDb.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${upgradeSchema} CASCADE`);
    }
  }, 20_000);

  it("prefers a newer same-day covering API balance observation on a linked CSV and synced wallet in both listWallets and Balance Sheet", async () => {
    const company = await companyStore(database).createCompany(owner, "Same Day Sync Ltd");
    const stmts = statementStore(database);
    const wStore = walletStore(database);

    const csv = [
      "Date,Description,Amount (GBP),Balance (GBP)",
      "2026-04-10,Deposit,100.00,100.00",
    ].join("\n");
    const mapping = {
      accountName: "Operating CSV",
      currency: "GBP" as const,
      delimiter: "," as const,
      numberFormat: "dot" as const,
      dateColumn: "Date",
      dateFormat: "iso" as const,
      descriptionColumn: "Description",
      amountMode: "signed" as const,
      amountColumn: "Amount (GBP)",
      balanceColumn: "Balance (GBP)",
    };
    const prev = await stmts.previewGenericCsv(owner, company.id, csv, mapping);
    await stmts.confirmGenericCsv(owner, company.id, csv, mapping, prev.fileHash);
    // Anchor CSV import timestamp at 10:00Z on 2026-04-10
    await database.query(
      "UPDATE statement_transaction SET imported_at = '2026-04-10T10:00:00Z'::timestamptz WHERE company_id = $1",
      [company.id],
    );

    // Seed a Starling connected account and same-day 15:00Z API balance observation of £150.00
    const connId = randomUUID();
    const accId = randomUUID();
    await database.query(
      `INSERT INTO bank_connection (
         id, company_id, connector_id, display_name, auth_kind, status,
         credentials_encrypted, credentials_iv, credentials_tag, created_by
       ) VALUES ($1,$2,'starling','Starling Live','token','active','enc','iv','tag',$3)`,
      [connId, company.id, owner],
    );
    await database.query(
      `INSERT INTO bank_connection_account (
         id, company_id, connection_id, external_account_id, account_name, currency, sync_enabled, created_at
       ) VALUES ($1,$2,$3,'ext-same-day','Starling Live','GBP',true,'2026-04-10T14:00:00Z'::timestamptz)`,
      [accId, company.id, connId],
    );
    await database.query(
      `INSERT INTO bank_account_balance_observation (
         id, company_id, account_id, provider, account_name, currency,
         balance_minor_units, observed_date, observed_at
       ) VALUES ($1,$2,$3,'starling','Starling Live','GBP',15000,'2026-04-10'::date,'2026-04-10T15:00:00Z'::timestamptz)`,
      [randomUUID(), company.id, accId],
    );

    const csvWallets = await wStore.listWallets(owner, company.id);
    const targetWallet = csvWallets.find((w) => w.name === "Operating CSV");
    expect(targetWallet).toBeDefined();
    await wStore.linkWalletSource(owner, company.id, {
      targetWalletId: targetWallet?.id ?? "",
      provider: "starling",
      accountName: "Starling Live",
      currency: "GBP",
    });

    const listed = await stmts.listWallets(owner, company.id);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      walletId: targetWallet?.id,
      latestBalance: { currency: "GBP", minorUnits: "15000" },
      latestBalanceSource: "api",
    });

    const bs = await balanceSheetStore(database).loadBalanceSheet(owner, company.id, "2026-04-10");
    expect(bs.cashValuation?.missingCount).toBe(0);
    expect(bs.cashValuation?.wallets).toEqual([
      expect.objectContaining({
        amount: { currency: "GBP", minorUnits: "15000" },
        observedDate: "2026-04-10",
        issue: null,
      }),
    ]);
  });
});
