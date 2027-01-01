import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { companyStore } from "../company-store";
import { statementStore } from "../imports/statement-store";
import { openingBalanceStore } from "../opening-balances/store";
import { bankTreatmentStore } from "../treatments/store";
import { createEnableBankingConnector } from "./providers/enable-banking";
import { bankSyncStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const gbLtd = { countryCode: "GB", businessType: "uk-ltd" } as const;
const ENCRYPTION_SECRET = "integration-test-enable-banking-secret-key-0123456789";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe.skipIf(!databaseUrl)("Enable Banking Open Banking OAuth integration", () => {
  const schema = `enable_banking_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const companies = companyStore(database);
  const statements = statementStore(database);
  const treatments = bankTreatmentStore(database);
  const openings = openingBalanceStore(database);
  const balanceSheets = balanceSheetStore(database);

  const user = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [user, "Founder", "eb-owner@example.test", outsider, "Outsider", "eb-other@example.test"],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("runs full OAuth connect, prevents CSRF/replay/cross-user hijack, reconciles Balance Sheet, enforces consent expiry, rotates session uid on 90-day renewal without losing history, and revokes sessions on disconnect", async () => {
    const company = await companies.createCompany(user, "Open Banking Ltd", gbLtd);
    const revokedSessions: string[] = [];
    const seenAuthStates: string[] = [];
    let sessionCounter = 0;
    let currentUid = "uid-session-1";
    let balanceAmount = "1250.00";
    let txRows: Record<string, unknown>[] = [
      {
        entry_reference: "eb-tx-001",
        status: "BOOK",
        booking_date: "2026-03-18",
        credit_debit_indicator: "CRDT",
        transaction_amount: { currency: "GBP", amount: "250.00" },
        debtor: { name: "Acme Client" },
        remittance_information: ["INV-101"],
      },
    ];

    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname === "/aspsps") {
        return jsonResponse({
          aspsps: [
            {
              name: "Revolut",
              country: "GB",
              psu_types: ["business", "personal"],
              maximum_consent_validity: 7_776_000,
            },
          ],
        });
      }
      if (method === "POST" && url.pathname === "/auth") {
        const body = JSON.parse(String(init?.body)) as { state: string; redirect_url: string };
        expect(body.redirect_url).toBe(
          "https://books.example.com/app/api/bank-sync/callback/enable-banking",
        );
        seenAuthStates.push(body.state);
        return jsonResponse({
          url: `https://tilisy.enablebanking.com/ais?state=${encodeURIComponent(body.state)}`,
        });
      }
      if (method === "POST" && url.pathname === "/sessions") {
        sessionCounter++;
        const code = (JSON.parse(String(init?.body)) as { code: string }).code;
        if (code === "code-mismatched-account") {
          return jsonResponse({
            session_id: `sess-${sessionCounter}`,
            aspsp: { name: "Revolut", country: "GB" },
            psu_type: "business",
            access: { valid_until: "2026-09-20T12:00:00.000Z" },
            accounts: [
              {
                uid: "uid-unrelated",
                identification_hash: "hash-completely-different-account",
                currency: "GBP",
                details: "Other Company Account",
              },
            ],
          });
        }
        currentUid = `uid-session-${sessionCounter}`;
        return jsonResponse({
          session_id: `sess-${sessionCounter}`,
          aspsp: { name: "Revolut", country: "GB" },
          psu_type: "business",
          access: {
            valid_until:
              sessionCounter === 1 ? "2026-06-25T12:00:00.000Z" : "2026-09-25T12:00:00.000Z",
          },
          accounts: [
            {
              uid: currentUid,
              identification_hash: "hash-revolut-gbp-main",
              account_id: { iban: "GB29REVO00997012345678" },
              currency: "GBP",
              details: "Business Main",
            },
          ],
        });
      }
      if (method === "GET" && url.pathname === `/accounts/${currentUid}/balances`) {
        return jsonResponse({
          balances: [
            { balance_type: "CLBD", balance_amount: { currency: "GBP", amount: balanceAmount } },
          ],
        });
      }
      if (method === "GET" && url.pathname === `/accounts/${currentUid}/transactions`) {
        return jsonResponse({ transactions: txRows });
      }
      if (method === "DELETE" && url.pathname.startsWith("/sessions/")) {
        revokedSessions.push(url.pathname.slice("/sessions/".length));
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${method} ${url.toString()}`);
    });

    let currentTime = new Date("2026-03-30T12:00:00.000Z");
    const connector = createEnableBankingConnector({
      appId: "test-eb-app",
      privateKeyPem: privateKey,
      apiUrl: "https://api.enablebanking.example",
    });
    const sync = bankSyncStore(database, {
      registry: { "enable-banking": connector },
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      appBaseUrl: "https://books.example.com",
      now: () => currentTime,
    });

    // 1) Outsider cannot list institutions or start OAuth (zero outbound calls)
    await expect(
      sync.listOAuthInstitutions(outsider, company.id, "enable-banking", "GB"),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      sync.startOAuthConnection(outsider, company.id, {
        connectorId: "enable-banking",
        institutionId: "Revolut",
        countryCode: "GB",
        psuType: "business",
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(fetcher).not.toHaveBeenCalled();

    // 2) Owner starts OAuth connection
    const banks = await sync.listOAuthInstitutions(user, company.id, "enable-banking", "GB");
    expect(banks[0]?.name).toBe("Revolut");

    const started = await sync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
      initialSyncDays: 30,
      maximumConsentValiditySeconds: 7_776_000,
    });
    const state1 = seenAuthStates[0];
    if (!state1) throw new Error("Expected initial OAuth state");
    expect(started.authUrl).toContain(encodeURIComponent(state1));

    // Verify plaintext state is NOT stored in bank_oauth_state
    const rawStateRows = await database.query<{ state_hash: string }>(
      "SELECT state_hash FROM bank_oauth_state",
    );
    expect(rawStateRows.rows).toHaveLength(1);
    expect(rawStateRows.rows[0]?.state_hash).not.toBe(state1);

    // 3) Cross-user hijack attempt MUST fail and MUST NOT consume the owner's state
    await expect(
      sync.completeOAuthCallback(outsider, "enable-banking", {
        code: "code-1",
        state: state1,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // 4) Concurrent double-callback race: exactly ONE succeeds, the replay fails!
    const settled = await Promise.allSettled([
      sync.completeOAuthCallback(user, "enable-banking", { code: "code-1", state: state1 }),
      sync.completeOAuthCallback(user, "enable-banking", { code: "code-1", state: state1 }),
    ]);
    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const completed = fulfilled[0]?.value;
    if (!completed) throw new Error("Expected winning OAuth callback");
    expect(completed.companyId).toBe(company.id);
    expect(completed.isReconnect).toBe(false);
    expect(completed.sync).toMatchObject({ status: "succeeded", importedCount: 1 });
    expect(completed.connection.authKind).toBe("oauth");
    expect(completed.connection.consentExpiresAt).toBe("2026-06-25T12:00:00.000Z");

    const firstAccount = completed.connection.accounts[0];
    if (!firstAccount) throw new Error("Expected discovered account");
    const initialAccountId = firstAccount.id;
    const initialAccountName = firstAccount.accountName;

    // Classify income + record opening balance -> Balance Sheet reconciles cleanly!
    const importedTxs = await statements.listTransactions(user, company.id);
    const txRow = importedTxs.find((r) => r.transactionId === "eb-tx-001");
    if (!txRow) throw new Error("Expected imported transaction");
    expect(txRow.provider).toBe("enable-banking");
    await treatments.recordTreatment(user, company.id, {
      approvalId: randomUUID(),
      transactionId: txRow.id,
      evidenceHash: txRow.evidenceHash,
      kind: "other-income",
      note: "Client receipt",
    });
    await openings.saveOpeningBalance(user, company.id, {
      accountKind: "wallet",
      provider: "enable-banking",
      account: initialAccountName,
      currency: "GBP",
      amount: "1000.00",
      asOfDate: "2026-03-01",
      operationId: randomUUID(),
    });
    const bs = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(bs.issues).toEqual([]);
    expect(bs.cashValuation?.total).toEqual({ currency: "GBP", minorUnits: "125000" });

    // 5) Advance clock past consent_expires_at -> sync transitions to needs-reauth WITHOUT hitting bank API
    currentTime = new Date("2026-06-26T12:00:00.000Z");
    const callsBeforeExpirySync = fetcher.mock.calls.length;
    const expiredRun = await sync.syncConnection(user, company.id, completed.connection.id);
    expect(expiredRun.status).toBe("failed");
    expect(expiredRun.errorMessage).toMatch(/consent has expired/i);
    expect(fetcher.mock.calls.length).toBe(callsBeforeExpirySync);

    const [expiredView] = await sync.listConnections(user, company.id);
    expect(expiredView?.status).toBe("needs-reauth");

    // 6) Renewing with a completely different account MUST fail with conflict AND revoke the new orphan session
    await sync.startOAuthReconnect(user, company.id, completed.connection.id);
    const mismatchState = seenAuthStates[1];
    if (!mismatchState) throw new Error("Expected mismatch OAuth state");
    await expect(
      sync.completeOAuthCallback(user, "enable-banking", {
        code: "code-mismatched-account",
        state: mismatchState,
      }),
    ).rejects.toMatchObject({ code: "conflict", companyId: company.id });
    expect(revokedSessions).toContain("sess-2");

    // 7) Valid 90-day consent renewal rotates session_id and session-scoped account uid
    //    while preserving account ID, canonical wallet name, cursor, and revoking the old session!
    await sync.startOAuthReconnect(user, company.id, completed.connection.id);
    const renewState = seenAuthStates[2];
    if (!renewState) throw new Error("Expected renew OAuth state");
    balanceAmount = "1300.00";
    txRows = [
      ...txRows,
      {
        entry_reference: "eb-tx-002",
        status: "BOOK",
        booking_date: "2026-06-26",
        credit_debit_indicator: "CRDT",
        transaction_amount: { currency: "GBP", amount: "50.00" },
        debtor: { name: "Renewal Client" },
      },
    ];

    const renewed = await sync.completeOAuthCallback(user, "enable-banking", {
      code: "code-renew-valid",
      state: renewState,
    });
    expect(renewed.isReconnect).toBe(true);
    expect(renewed.connection.status).toBe("active");
    expect(renewed.connection.consentExpiresAt).toBe("2026-09-25T12:00:00.000Z");
    expect(renewed.connection.accounts[0]?.id).toBe(initialAccountId);
    expect(renewed.connection.accounts[0]?.accountName).toBe(initialAccountName);
    expect(renewed.sync).toMatchObject({ status: "succeeded", importedCount: 1 });
    // Old session sess-1 was revoked on renewal!
    expect(revokedSessions).toContain("sess-1");

    // 8) Abort state on bank cancellation returns companyId once, then null on replay
    await sync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
    });
    const abortState = seenAuthStates[3];
    if (!abortState) throw new Error("Expected abort OAuth state");
    expect(await sync.abortOAuthState(user, "enable-banking", abortState)).toEqual({
      companyId: company.id,
    });
    expect(await sync.abortOAuthState(user, "enable-banking", abortState)).toBeNull();

    // 9) Disconnect wipes encrypted credentials and best-effort revokes active remote session sess-3
    await sync.disconnectConnection(user, company.id, completed.connection.id);
    expect(revokedSessions).toContain("sess-3");
    expect(await sync.listConnections(user, company.id)).toEqual([]);

    const tombstoned = await database.query<{
      status: string;
      credentials_encrypted: string | null;
    }>("SELECT status, credentials_encrypted FROM bank_connection WHERE id = $1", [
      completed.connection.id,
    ]);
    expect(tombstoned.rows[0]).toEqual({ status: "disconnected", credentials_encrypted: null });
  });

  it("rejects expired OAuth states and revokes callback access when membership is removed mid-flow", async () => {
    const company = await companies.createCompany(user, "Expiry And Access Ltd", gbLtd);
    const states: string[] = [];
    let sessionCalls = 0;

    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth") {
        const body = JSON.parse(String(init?.body)) as { state: string };
        states.push(body.state);
        return jsonResponse({ url: "https://tilisy.enablebanking.com/ais?ok=1" });
      }
      if (url.pathname === "/sessions") {
        sessionCalls++;
        return jsonResponse({ session_id: "should-not-run", accounts: [] });
      }
      throw new Error(`Unexpected URL: ${url.toString()}`);
    });

    let currentTime = new Date("2026-04-01T10:00:00.000Z");
    const connector = createEnableBankingConnector({
      appId: "test-eb-app",
      privateKeyPem: privateKey,
      apiUrl: "https://api.enablebanking.example",
    });
    const sync = bankSyncStore(database, {
      registry: { "enable-banking": connector },
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      appBaseUrl: "https://books.example.com",
      now: () => currentTime,
    });

    // 1) Expired state (>15 min TTL) must fail before hitting /sessions
    await sync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
    });
    currentTime = new Date("2026-04-01T10:16:00.000Z");
    const expiredState = states[0];
    if (!expiredState) throw new Error("Expected expired OAuth state");
    await expect(
      sync.completeOAuthCallback(user, "enable-banking", {
        code: "late-code",
        state: expiredState,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(sessionCalls).toBe(0);

    // 2) Membership revoked between start and callback must fail before hitting /sessions
    await sync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
    });
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      company.id,
      user,
    ]);
    const revokedState = states[1];
    if (!revokedState) throw new Error("Expected revoked-member OAuth state");
    await expect(
      sync.completeOAuthCallback(user, "enable-banking", {
        code: "revoked-member-code",
        state: revokedState,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(sessionCalls).toBe(0);
  });

  it("blocks stale concurrent renewals, revokes sessions on mid-exchange disconnect or encryption failure, and flags Balance Sheet statement-gap on restricted history", async () => {
    const company = await companies.createCompany(user, "Concurrency & Gap Ltd", gbLtd);
    const states: string[] = [];
    const revokedSessions: string[] = [];
    let sessionSeq = 0;
    let triggerDisconnectDuringExchange = false;
    let failWithWrongPeriod = false;
    let currentUid = "uid-conc-1";

    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/auth") {
        const body = JSON.parse(String(init?.body)) as { state: string };
        states.push(body.state);
        return jsonResponse({ url: "https://tilisy.enablebanking.com/ais?ok=1" });
      }
      if (method === "POST" && url.pathname === "/sessions") {
        sessionSeq++;
        const sessId = `sess-conc-${sessionSeq}`;
        currentUid = `uid-conc-${sessionSeq}`;
        if (triggerDisconnectDuringExchange) {
          triggerDisconnectDuringExchange = false;
          await sync.disconnectConnection(user, company.id, connId);
        }
        return jsonResponse({
          session_id: sessId,
          aspsp: { name: "Revolut", country: "GB" },
          psu_type: "business",
          access: {
            valid_until: `2026-0${Math.min(9, sessionSeq + 5)}-20T12:00:00.000Z`,
          },
          accounts: [
            {
              uid: currentUid,
              identification_hash: "hash-conc-gbp",
              account_id: { iban: "GB29REVO00997099887766" },
              currency: "GBP",
              details: "Main",
            },
          ],
        });
      }
      if (method === "GET" && url.pathname.endsWith("/transactions")) {
        if (failWithWrongPeriod && url.searchParams.get("date_from")) {
          return jsonResponse({ error: "WRONG_TRANSACTIONS_PERIOD" }, 422);
        }
        return jsonResponse({
          transactions: [
            {
              entry_reference: "er-conc-1",
              status: "BOOK",
              booking_date: "2026-03-20",
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "100.00" },
              debtor: { name: "Client" },
            },
          ],
        });
      }
      if (method === "GET" && url.pathname.endsWith("/balances")) {
        return jsonResponse({
          balances: [
            {
              balance_type: "ITBD",
              reference_date: "2026-03-30",
              balance_amount: { currency: "GBP", amount: "100.00" },
            },
          ],
        });
      }
      if (method === "DELETE" && url.pathname.startsWith("/sessions/")) {
        revokedSessions.push(url.pathname.slice("/sessions/".length));
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${method} ${url.toString()}`);
    });

    const currentTime = new Date("2026-03-30T12:00:00.000Z");
    const connector = createEnableBankingConnector({
      appId: "test-eb-app",
      privateKeyPem: privateKey,
      apiUrl: "https://api.enablebanking.example",
    });
    const sync = bankSyncStore(database, {
      registry: { "enable-banking": connector },
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      appBaseUrl: "https://books.example.com",
      now: () => currentTime,
    });

    // 1) Initial connect with WRONG_TRANSACTIONS_PERIOD restricted history -> Balance Sheet MUST flag statement-gap!
    failWithWrongPeriod = true;
    await sync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
    });
    const initState = states[0];
    if (!initState) throw new Error("Missing init state");
    const initial = await sync.completeOAuthCallback(user, "enable-banking", {
      code: "c-init",
      state: initState,
    });
    const connId = initial.connection.id;
    expect(initial.sync.status).toBe("partial");
    const bsRestricted = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(bsRestricted.issues).toContain("statement-gap");
    failWithWrongPeriod = false;

    // 2) Two distinct renewal flows start at revision 1; renewal B commits revision 2 ->
    //    older renewal A MUST be rejected and NEVER supersede B or revoke B's session!
    await sync.startOAuthReconnect(user, company.id, connId);
    await sync.startOAuthReconnect(user, company.id, connId);
    const renewStateA = states[1];
    const renewStateB = states[2];
    if (!renewStateA || !renewStateB) throw new Error("Missing concurrent renewal states");

    const winnerB = await sync.completeOAuthCallback(user, "enable-banking", {
      code: "c-renew-b",
      state: renewStateB,
    });
    expect(winnerB.connection.consentExpiresAt).toBe("2026-07-20T12:00:00.000Z");

    await expect(
      sync.completeOAuthCallback(user, "enable-banking", {
        code: "c-renew-a",
        state: renewStateA,
      }),
    ).rejects.toMatchObject({ code: "conflict", companyId: company.id });
    // Renewal B's session (sess-conc-2) must remain active and NOT be revoked
    expect(revokedSessions).not.toContain("sess-conc-2");

    // 3) Disconnect mid-exchange MUST reject renewal commit AND revoke the newly issued session!
    await sync.startOAuthReconnect(user, company.id, connId);
    const disconnectState = states[3];
    if (!disconnectState) throw new Error("Missing disconnect-race state");
    triggerDisconnectDuringExchange = true;
    await expect(
      sync.completeOAuthCallback(user, "enable-banking", {
        code: "c-disconnect-race",
        state: disconnectState,
      }),
    ).rejects.toMatchObject({ code: "not-found", companyId: company.id });
    expect(revokedSessions).toContain("sess-conc-3");

    // 4) Encryption misconfiguration during callback MUST preserve companyId + reason config_error AND revoke session!
    const badCryptoSync = bankSyncStore(database, {
      registry: { "enable-banking": connector },
      fetcher,
      encryptionSecret: "too-short",
      appBaseUrl: "https://books.example.com",
      now: () => currentTime,
    });
    await badCryptoSync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
    });
    const badCryptoState = states[4];
    if (!badCryptoState) throw new Error("Missing bad-crypto state");
    await expect(
      badCryptoSync.completeOAuthCallback(user, "enable-banking", {
        code: "c-bad-crypto",
        state: badCryptoState,
      }),
    ).rejects.toMatchObject({ companyId: company.id, reason: "config_error" });
    expect(revokedSessions).toContain("sess-conc-4");
  });

  it("completes 90-day paginated backfill across exhausted budgets, reconciles historical closing balances imported next day, serializes simultaneous competing renewals, and preserves companyId on unconfigured callback", async () => {
    const company = await companies.createCompany(user, "Backfill & Historical CLBD Ltd", gbLtd);
    const states: string[] = [];
    const revokedSessions: string[] = [];
    const revokedUids = new Set<string>();
    const sessionByCode = new Map<string, { sessionId: string; uid: string }>();
    const uidBySession = new Map<string, string>();
    let sessionSeq = 0;

    // Generate 90 daily transactions from 2026-01-01 to 2026-03-31 (1 page per day!)
    const allDays: string[] = [];
    for (let i = 0; i < 90; i++) {
      const d = new Date(Date.UTC(2026, 0, 1 + i));
      allDays.push(d.toISOString().slice(0, 10));
    }

    // Barrier for testing two truly simultaneous renewal callbacks racing into the DB commit lock
    let barrierCount = 0;
    let releaseBarrier: (() => void) | null = null;
    let enableBarrier = false;

    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/auth") {
        const body = JSON.parse(String(init?.body)) as { state: string };
        states.push(body.state);
        return jsonResponse({ url: "https://tilisy.enablebanking.com/ais?ok=1" });
      }
      if (method === "POST" && url.pathname === "/sessions") {
        // Capture sequence BEFORE awaiting the barrier so concurrent calls get distinct session IDs and UIDs.
        const body = JSON.parse(String(init?.body)) as { code: string };
        const mySeq = ++sessionSeq;
        const sessId = `sess-bf-${mySeq}`;
        const myUid = `uid-bf-${mySeq}`;
        sessionByCode.set(body.code, { sessionId: sessId, uid: myUid });
        uidBySession.set(sessId, myUid);
        if (enableBarrier) {
          barrierCount++;
          if (barrierCount === 1) {
            await new Promise<void>((resolve) => {
              releaseBarrier = resolve;
            });
          } else if (releaseBarrier) {
            releaseBarrier();
            releaseBarrier = null;
          }
        }
        return jsonResponse({
          session_id: sessId,
          aspsp: { name: "Revolut", country: "GB" },
          psu_type: "business",
          access: { valid_until: "2026-09-30T12:00:00.000Z" },
          accounts: [
            {
              uid: myUid,
              identification_hash: "hash-bf-gbp",
              account_id: { iban: "GB29REVO00997055443322" },
              currency: "GBP",
              details: "Backfill Main",
            },
          ],
        });
      }
      if (method === "GET" && url.pathname.endsWith("/transactions")) {
        const uid = url.pathname.split("/")[2] ?? "";
        if (revokedUids.has(uid)) {
          return jsonResponse({ error: "EXPIRED_SESSION" }, 401);
        }
        const from = url.searchParams.get("date_from") ?? "2026-01-01";
        const to = url.searchParams.get("date_to") ?? "2026-03-31";
        const matching = allDays.filter((d) => d >= from && d <= to);
        const pageIdx = Number(url.searchParams.get("continuation_key") ?? "0");
        const day = matching[pageIdx];
        if (!day) return jsonResponse({ continuation_key: null, transactions: [] });
        const hasMore = pageIdx + 1 < matching.length;
        return jsonResponse({
          continuation_key: hasMore ? String(pageIdx + 1) : null,
          transactions: [
            {
              entry_reference: `er-day-${day}`,
              status: "BOOK",
              booking_date: day,
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "1.00" },
              debtor: { name: "Daily Client" },
            },
          ],
        });
      }
      if (method === "GET" && url.pathname.endsWith("/balances")) {
        const uid = url.pathname.split("/")[2] ?? "";
        if (revokedUids.has(uid)) {
          return jsonResponse({ error: "EXPIRED_SESSION" }, 401);
        }
        // Bank returns BOTH yesterday's CLBD (£90.00) AND today's ITBD (£90.00) -> BOTH must be persisted!
        return jsonResponse({
          balances: [
            {
              balance_type: "CLBD",
              reference_date: "2026-03-31",
              balance_amount: { currency: "GBP", amount: "90.00" },
            },
            {
              balance_type: "ITBD",
              reference_date: "2026-04-01",
              balance_amount: { currency: "GBP", amount: "90.00" },
            },
          ],
        });
      }
      if (method === "DELETE" && url.pathname.startsWith("/sessions/")) {
        const sessId = url.pathname.slice("/sessions/".length);
        revokedSessions.push(sessId);
        const uid = uidBySession.get(sessId);
        if (uid) revokedUids.add(uid);
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${method} ${url.toString()}`);
    });

    // Advance clock by 1 second on each `now()` call so balance observation timestamp is strictly after startedAt
    let tick = 0;
    const tickingNow = () => new Date(Date.parse("2026-04-01T12:00:00.000Z") + ++tick * 1000);
    const connector = createEnableBankingConnector({
      appId: "test-eb-app",
      privateKeyPem: privateKey,
      apiUrl: "https://api.enablebanking.example",
    });
    const sync = bankSyncStore(database, {
      registry: { "enable-banking": connector },
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      appBaseUrl: "https://books.example.com",
      now: tickingNow,
    });

    // 1) Initial connect (91 days ending 2026-04-01 -> covers 2026-01-01..2026-04-01) hits 50-page budget,
    //    then follow-up sync runs resume strictly forward until all 90 days are imported!
    await sync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
      initialSyncDays: 91,
    });
    const initState = states[0];
    if (!initState) throw new Error("Missing backfill init state");

    const run1 = await sync.completeOAuthCallback(user, "enable-banking", {
      code: "c-bf-1",
      state: initState,
    });
    expect(run1.sync.status).toBe("partial");
    expect(run1.sync.importedCount).toBeGreaterThanOrEqual(35);

    const run2 = await sync.syncConnection(user, company.id, run1.connection.id);
    expect(run2.importedCount).toBeGreaterThanOrEqual(35);

    const run3 = await sync.syncConnection(user, company.id, run1.connection.id);
    expect(run3.status).toBe("succeeded");

    const allImported = await statements.listTransactions(user, company.id);
    expect(allImported).toHaveLength(90);

    // 2) Classify all 90 receipts (£90.00 total) and check Balance Sheet as of 2026-03-31:
    //    Imported on 2026-04-01 with bank returning 2026-03-31 CLBD (£90.00) -> MUST reconcile with ZERO issues!
    for (const row of allImported) {
      await treatments.recordTreatment(user, company.id, {
        approvalId: randomUUID(),
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        kind: "other-income",
        note: "Daily sale",
      });
    }
    const bsMar31 = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(bsMar31.issues).toEqual([]);
    expect(bsMar31.cashValuation?.total).toEqual({ currency: "GBP", minorUnits: "9000" });

    // 3) Truly simultaneous competing renewal callbacks reaching the locked commit guard:
    //    exactly ONE wins, the loser rejects with conflict AND revokes its own session!
    await sync.startOAuthReconnect(user, company.id, run1.connection.id);
    await sync.startOAuthReconnect(user, company.id, run1.connection.id);
    const raceA = states[1];
    const raceB = states[2];
    if (!raceA || !raceB) throw new Error("Missing race states");

    enableBarrier = true;
    const raceResults = await Promise.allSettled([
      sync.completeOAuthCallback(user, "enable-banking", { code: "c-race-a", state: raceA }),
      sync.completeOAuthCallback(user, "enable-banking", { code: "c-race-b", state: raceB }),
    ]);
    enableBarrier = false;

    const winners = raceResults.filter((r) => r.status === "fulfilled");
    const losers = raceResults.filter((r) => r.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.reason).toMatchObject({ code: "conflict", companyId: company.id });

    // Verify directly from PostgreSQL + callback code mapping which session won, that ONLY
    // the superseded initial session and losing race session were revoked, and that the winning
    // persisted UID succeeds on a follow-up sync (revoked UIDs return HTTP 401)!
    const winnerIndex = raceResults.findIndex((r) => r.status === "fulfilled");
    const winningCode = winnerIndex === 0 ? "c-race-a" : "c-race-b";
    const losingCode = winnerIndex === 0 ? "c-race-b" : "c-race-a";
    const winningIssued = sessionByCode.get(winningCode);
    const losingIssued = sessionByCode.get(losingCode);
    if (!winningIssued || !losingIssued) throw new Error("Missing race session mappings");

    expect(revokedSessions).toContain("sess-bf-1");
    expect(revokedSessions).toContain(losingIssued.sessionId);
    expect(revokedSessions).not.toContain(winningIssued.sessionId);

    const persistedAcc = await database.query<{ external_sub_id: string }>(
      "SELECT external_sub_id FROM bank_connection_account WHERE connection_id = $1",
      [run1.connection.id],
    );
    expect(persistedAcc.rows[0]?.external_sub_id).toBe(winningIssued.uid);
    const postRaceSync = await sync.syncConnection(user, company.id, run1.connection.id);
    expect(postRaceSync.status).toBe("succeeded");

    // 4) Unconfigured connector during callback MUST still route error with companyId and reason config_error!
    await sync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
    });
    const unconfState = states[3];
    if (!unconfState) throw new Error("Missing unconfigured state");

    const unconfiguredConnector = createEnableBankingConnector({ appId: "", privateKeyPem: "" });
    const unconfiguredSync = bankSyncStore(database, {
      registry: { "enable-banking": unconfiguredConnector },
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      appBaseUrl: "https://books.example.com",
      now: tickingNow,
    });
    await expect(
      unconfiguredSync.completeOAuthCallback(user, "enable-banking", {
        code: "c-unconf",
        state: unconfState,
      }),
    ).rejects.toMatchObject({ companyId: company.id, reason: "config_error" });
  });

  it("flags Balance Sheet gap when initial sync fails, detects replaced entry references without blocking identical transactions, and cools down on HTTP 429 without pausing in error", async () => {
    const company = await companies.createCompany(user, "Gap & Ref Protection Ltd", gbLtd);
    const states: string[] = [];
    let failInitialTx = true;
    let return429 = false;
    let txList: Record<string, unknown>[] = [];

    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST" && url.pathname === "/auth") {
        const body = JSON.parse(String(init?.body)) as { state: string };
        states.push(body.state);
        return jsonResponse({ url: "https://tilisy.enablebanking.com/ais?ok=1" });
      }
      if (method === "POST" && url.pathname === "/sessions") {
        return jsonResponse({
          session_id: "sess-guard-1",
          aspsp: { name: "Revolut", country: "GB" },
          psu_type: "business",
          access: { valid_until: "2026-09-30T12:00:00.000Z" },
          accounts: [
            {
              uid: "uid-guard-1",
              identification_hash: "hash-guard-gbp",
              account_id: { iban: "GB29REVO00997011223344" },
              currency: "GBP",
              details: "Guard Main",
            },
          ],
        });
      }
      if (method === "GET" && url.pathname.endsWith("/transactions")) {
        if (return429) return jsonResponse({ error: "RATE_LIMIT" }, 429);
        if (failInitialTx) return jsonResponse({ error: "UPSTREAM_503" }, 503);
        return jsonResponse({ transactions: txList });
      }
      if (method === "GET" && url.pathname.endsWith("/balances")) {
        return jsonResponse({
          balances: [
            {
              balance_type: "CLBD",
              reference_date: "2026-03-31",
              balance_amount: { currency: "GBP", amount: "0.00" },
            },
          ],
        });
      }
      if (method === "DELETE") return new Response(null, { status: 204 });
      throw new Error(`Unexpected: ${method} ${url.toString()}`);
    });

    let tick = 0;
    const tickingNow = () => new Date(Date.parse("2026-03-31T12:00:00.000Z") + ++tick * 1000);
    const connector = createEnableBankingConnector({
      appId: "test-eb-app",
      privateKeyPem: privateKey,
      apiUrl: "https://api.enablebanking.example",
    });
    const sync = bankSyncStore(database, {
      registry: { "enable-banking": connector },
      fetcher,
      encryptionSecret: ENCRYPTION_SECRET,
      appBaseUrl: "https://books.example.com",
      now: tickingNow,
    });

    // 1) Initial sync fails (503) on a £0 closing balance account -> Balance Sheet MUST flag statement-gap!
    await sync.startOAuthConnection(user, company.id, {
      connectorId: "enable-banking",
      institutionId: "Revolut",
      countryCode: "GB",
      psuType: "business",
    });
    const state1 = states[0];
    if (!state1) throw new Error("Missing state1");
    const initRes = await sync.completeOAuthCallback(user, "enable-banking", {
      code: "c-guard",
      state: state1,
    });
    expect(initRes.sync.status).toBe("failed");
    const bsAfterFailedInit = await balanceSheets.loadBalanceSheet(user, company.id, "2026-03-31");
    expect(bsAfterFailedInit.issues).toContain("statement-gap");

    // 2) Initial sync recovers with two legitimate identical £5 coffees + one £1,000 receipt -> all 3 imported!
    failInitialTx = false;
    txList = [
      {
        entry_reference: "er-coffee-1",
        status: "BOOK",
        booking_date: "2026-03-20",
        credit_debit_indicator: "DBIT",
        transaction_amount: { currency: "GBP", amount: "5.00" },
        creditor: { name: "Coffee Shop" },
      },
      {
        entry_reference: "er-coffee-2",
        status: "BOOK",
        booking_date: "2026-03-20",
        credit_debit_indicator: "DBIT",
        transaction_amount: { currency: "GBP", amount: "5.00" },
        creditor: { name: "Coffee Shop" },
      },
      {
        entry_reference: "er-receipt-old",
        status: "BOOK",
        booking_date: "2026-03-21",
        credit_debit_indicator: "CRDT",
        transaction_amount: { currency: "GBP", amount: "1000.00" },
        debtor: { name: "Enterprise Client" },
      },
    ];
    const okRun = await sync.syncConnection(user, company.id, initRes.connection.id);
    expect(okRun).toMatchObject({ status: "succeeded", importedCount: 3 });

    // 3) Bank re-generates er-receipt-old -> er-receipt-new during overlap window -> MUST fail with conflict and NOT duplicate £1,000!
    const [coffee1, coffee2] = txList;
    if (!coffee1 || !coffee2) throw new Error("Expected coffee transactions");
    txList = [
      coffee1,
      coffee2,
      {
        entry_reference: "er-receipt-new",
        status: "BOOK",
        booking_date: "2026-03-21",
        credit_debit_indicator: "CRDT",
        transaction_amount: { currency: "GBP", amount: "1000.00" },
        debtor: { name: "Enterprise Client" },
      },
    ];
    const dupGuardRun = await sync.syncConnection(user, company.id, initRes.connection.id);
    expect(dupGuardRun.status).toBe("failed");
    expect(dupGuardRun.errorMessage).toMatch(/bank reference changed/i);
    expect(await statements.listTransactions(user, company.id)).toHaveLength(3);

    // 4) Six consecutive HTTP 429 rate-limit responses keep connection active (never permanently pausing in `error`)!
    return429 = true;
    for (let i = 0; i < 6; i++) {
      const r = await sync.syncConnection(user, company.id, initRes.connection.id);
      expect(r.status).toBe("failed");
    }
    const [afterRateLimits] = await sync.listConnections(user, company.id);
    expect(afterRateLimits?.status).toBe("active");
    expect(afterRateLimits?.nextSyncAt).toBeTruthy();
  });
});
