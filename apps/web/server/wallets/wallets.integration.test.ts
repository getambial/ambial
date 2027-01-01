import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { cashValuation } from "../balance-sheet/cash-valuation";
import { checkStatementHistory } from "../balance-sheet/evidence";
import {
  defaultBankConnectorRegistry,
  getBankConnector,
  syncedBankProvidersFromRegistry,
} from "../bank-sync/registry";
import { bankSyncStore } from "../bank-sync/store";
import type { BankConnectorRegistryMap, TokenBankTransactionConnector } from "../bank-sync/types";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { openingBalanceStore } from "../opening-balances/store";
import { periodLockStore } from "../period-locks/store";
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
  });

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
  });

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
  });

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
});
