import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { defaultBankConnectorRegistry } from "../bank-sync/registry";
import type { BankConnectorRegistryMap, TokenBankTransactionConnector } from "../bank-sync/types";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { openingBalanceStore } from "../opening-balances/store";
import { walletStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

function syntheticBankConnector(id: string): TokenBankTransactionConnector {
  return {
    descriptor: {
      id: "starling",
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
      return { displayName: "Synthetic Bank", accounts: [] };
    },
    async syncAccount() {
      return { transactions: [] };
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
  });

  it("supports synthetic bank-transaction connectors via semantic registry and preserves unconfigured provider history", async () => {
    const company = await companyStore(database).createCompany(owner, "Semantic Providers Ltd");
    const customRegistry: BankConnectorRegistryMap = {
      ...defaultBankConnectorRegistry,
      "nordigen-test": syntheticBankConnector("nordigen-test"),
    };

    // Migration 0041 slug CHECK constraint accepts canonical lowercase slugs and rejects invalid slugs
    await seedSyncedRow({
      companyId: company.id,
      userId: owner,
      provider: "nordigen-test",
      account: "Nordigen EUR",
      currency: "EUR",
      date: "2026-04-03",
      sourceId: "n1",
      amountMinorUnits: "25000",
      description: "Client wire",
      balanceMinorUnits: "25000",
      observedAtIso: "2026-04-04T08:00:00Z",
    });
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
