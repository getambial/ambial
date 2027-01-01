import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createEnableBankingConnector,
  createEnableBankingJwt,
  type EnableBankingConfig,
} from "./enable-banking";

vi.mock("server-only", () => ({}));

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const TEST_CONFIG: EnableBankingConfig = {
  appId: "eb-test-app-1234",
  privateKeyPem: privateKey,
  apiUrl: "https://api.enablebanking.example",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Enable Banking RS256 JWT signing", () => {
  it("produces a valid RS256 JWT verifiable against the matching RSA public key", () => {
    const fixedNow = () => new Date("2026-04-01T12:00:00.000Z");
    const jwt = createEnableBankingJwt(TEST_CONFIG, fixedNow);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);

    const [encodedHeader = "", encodedPayload = "", encodedSig = ""] = parts;
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));

    expect(header).toEqual({
      alg: "RS256",
      typ: "JWT",
      kid: "eb-test-app-1234",
    });
    const expectedIat = Math.floor(new Date("2026-04-01T12:00:00.000Z").getTime() / 1000);
    expect(payload).toEqual({
      iss: "enablebanking.com",
      aud: "api.enablebanking.com",
      iat: expectedIat,
      exp: expectedIat + 300,
    });

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${encodedHeader}.${encodedPayload}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(encodedSig, "base64url"))).toBe(true);
  });

  it("rejects non-RSA private keys and unconfigured credentials", () => {
    const ec = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    expect(() => createEnableBankingJwt({ appId: "app-1", privateKeyPem: ec.privateKey })).toThrow(
      /RSA key/i,
    );
    expect(() => createEnableBankingJwt({ appId: "", privateKeyPem: "" })).toThrow(
      /not configured/i,
    );
  });
});

describe("Enable Banking OAuth connector", () => {
  const connector = createEnableBankingConnector(TEST_CONFIG);

  it("lists and normalises ASPSPs, clamps consent validity to bank max and rejects both javascript: and unrelated HTTPS redirect origins", async () => {
    let capturedAuthBody: Record<string, unknown> | null = null;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      expect(init?.headers).toMatchObject({ Authorization: expect.stringMatching(/^Bearer /) });
      if (url.endsWith("/aspsps?country=GB")) {
        return jsonResponse({
          aspsps: [
            {
              name: "Revolut",
              country: "GB",
              logo: "https://cdn.enablebanking.example/revolut.png",
              psu_types: ["business", "personal"],
              maximum_consent_validity: 7_776_000,
            },
            {
              name: "Barclays",
              country: "GB",
              logo: "http://insecure.example/logo.png",
              psu_types: ["business"],
              maximum_consent_validity: 2_592_000,
              beta: true,
            },
            {
              name: "Revolut",
              country: "GB",
              psu_types: ["personal"],
            },
          ],
        });
      }
      if (url.endsWith("/auth")) {
        capturedAuthBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ url: "https://tilisy.enablebanking.com/ais?token=abc" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const fixedNow = () => new Date("2026-04-01T12:00:00.000Z");
    const banks = await connector.listInstitutions("gb", fetcher, fixedNow);
    expect(banks).toEqual([
      {
        id: "Barclays",
        name: "Barclays",
        countryCode: "GB",
        logoUrl: undefined,
        psuTypes: ["business"],
        maximumConsentValiditySeconds: 2_592_000,
        beta: true,
      },
      {
        id: "Revolut",
        name: "Revolut",
        countryCode: "GB",
        logoUrl: "https://cdn.enablebanking.example/revolut.png",
        psuTypes: ["business", "personal"],
        maximumConsentValiditySeconds: 7_776_000,
      },
    ]);

    const started = await connector.startAuthorization(
      {
        institutionId: "Barclays",
        countryCode: "GB",
        psuType: "business",
        redirectUrl: "https://books.example.com/app/api/bank-sync/callback/enable-banking",
        state: "state-xyz",
        maximumConsentValiditySeconds: 2_592_000,
      },
      fetcher,
      fixedNow,
    );
    expect(started.authUrl).toBe("https://tilisy.enablebanking.com/ais?token=abc");
    const expectedValidUntil = new Date(
      fixedNow().getTime() + (2_592_000 - 300) * 1000,
    ).toISOString();
    expect(capturedAuthBody).toMatchObject({
      access: { balances: true, transactions: true, valid_until: expectedValidUntil },
      aspsp: { name: "Barclays", country: "GB" },
      psu_type: "business",
      state: "state-xyz",
    });

    for (const badUrl of [
      "javascript:alert(1)",
      "https://evil.example/phish",
      "http://enablebanking.com/ais",
    ]) {
      const badFetcher = vi.fn<typeof fetch>(async () => jsonResponse({ url: badUrl }));
      await expect(
        connector.startAuthorization(
          {
            institutionId: "Revolut",
            countryCode: "GB",
            psuType: "business",
            redirectUrl: "https://books.example.com/app/api/bank-sync/callback/enable-banking",
            state: "state-bad",
          },
          badFetcher,
          fixedNow,
        ),
      ).rejects.toMatchObject({ code: "conflict", reason: "provider_error" });
    }

    // Custom API host on a multi-label public suffix (.co.uk) MUST NOT trust unrelated .co.uk origins!
    const ukApiConnector = createEnableBankingConnector({
      ...TEST_CONFIG,
      apiUrl: "https://api.example.co.uk",
    });
    const unrelatedUkFetcher = vi.fn<typeof fetch>(async () =>
      jsonResponse({ url: "https://unrelated.co.uk/ais" }),
    );
    await expect(
      ukApiConnector.startAuthorization(
        {
          institutionId: "Revolut",
          countryCode: "GB",
          psuType: "business",
          redirectUrl: "https://books.example.com/app/api/bank-sync/callback/enable-banking",
          state: "state-uk",
        },
        unrelatedUkFetcher,
        fixedNow,
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "provider_error" });
  });

  it("completes session with stable identification_hash, selects freshest booked balance (today ITBD > yesterday CLBD), rejects available-only balances and revokes orphan sessions on post-session failure", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/sessions")) {
        return jsonResponse({
          session_id: "sess-001",
          aspsp: { name: "Revolut", country: "GB" },
          psu_type: "business",
          access: { valid_until: "2026-06-30T11:55:00.000Z" },
          accounts: [
            {
              uid: "uid-gbp-1",
              identification_hash: "hash-gbp-stable",
              account_id: { iban: "GB29 REVO 0099 7012 3456 78" },
              currency: "GBP",
              details: "Business Main",
            },
            {
              uid: "uid-eur-2",
              account_id: { iban: "LT12 3250 0999 1234 5678" },
              currency: "EUR",
              product: "Revolut Euro Vault",
            },
            {
              uid: "uid-usd-avail-only",
              account_id: { iban: "US001234" },
              currency: "USD",
              details: "USD Operating",
            },
            {
              uid: "uid-sek-skip",
              currency: "SEK",
              details: "Unsupported SEK",
            },
          ],
        });
      }
      if (url.endsWith("/accounts/uid-gbp-1/balances")) {
        // Today's ITBD (£20.00) MUST beat yesterday's CLBD (£10.00) and ITAV (£999.00)!
        return jsonResponse({
          balances: [
            {
              balance_type: "CLBD",
              reference_date: "2026-03-31",
              balance_amount: { currency: "GBP", amount: "10.00" },
            },
            {
              balance_type: "ITBD",
              reference_date: "2026-04-01",
              balance_amount: { currency: "GBP", amount: "20.00" },
            },
            {
              balance_type: "ITAV",
              reference_date: "2026-04-01",
              balance_amount: { currency: "GBP", amount: "999.00" },
            },
          ],
        });
      }
      if (url.endsWith("/accounts/uid-eur-2/balances")) {
        // Yesterday's CLBD with overdraft must preserve yesterday's effective date, NOT today's wall-clock date!
        return jsonResponse({
          balances: [
            {
              balance_type: "CLBD",
              reference_date: "2026-03-31",
              balance_amount: { currency: "EUR", amount: "-450.25" },
            },
          ],
        });
      }
      if (url.endsWith("/accounts/uid-usd-avail-only/balances")) {
        // Available/expected balances MUST NEVER be substituted as booked cash
        return jsonResponse({
          balances: [
            { balance_type: "ITAV", balance_amount: { currency: "USD", amount: "500.00" } },
            { balance_type: "XPCD", balance_amount: { currency: "USD", amount: "510.00" } },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const fixedNow = () => new Date("2026-04-01T12:00:00.000Z");
    const completed = await connector.completeAuthorization(
      {
        code: "auth-code-1",
        expectedInstitutionId: "Revolut",
        expectedCountryCode: "GB",
        expectedPsuType: "business",
      },
      fetcher,
      fixedNow,
    );

    expect(completed.accounts).toEqual([
      {
        externalAccountId: "eb:hash:hash-gbp-stable",
        externalSubId: "uid-gbp-1",
        accountName: "Revolut Business Main ••5678",
        currency: "GBP",
        latestBalanceMinorUnits: 2_000n,
        latestBalanceDate: "2026-04-01",
        latestBalanceAt: "2026-04-01T12:00:00.000Z",
        balanceObservations: [
          {
            minorUnits: 2_000n,
            effectiveDate: "2026-04-01",
            observedAtIso: "2026-04-01T12:00:00.000Z",
          },
          {
            minorUnits: 1_000n,
            effectiveDate: "2026-03-31",
            observedAtIso: "2026-04-01T12:00:00.000Z",
          },
        ],
      },
      {
        externalAccountId: "eb:iban:LT123250099912345678",
        externalSubId: "uid-eur-2",
        accountName: "Revolut Euro Vault ••5678",
        currency: "EUR",
        latestBalanceMinorUnits: -45_025n,
        latestBalanceDate: "2026-03-31",
        latestBalanceAt: "2026-04-01T12:00:00.000Z",
        balanceObservations: [
          {
            minorUnits: -45_025n,
            effectiveDate: "2026-03-31",
            observedAtIso: "2026-04-01T12:00:00.000Z",
          },
        ],
      },
      {
        externalAccountId: "eb:iban:US001234",
        externalSubId: "uid-usd-avail-only",
        accountName: "Revolut USD Operating ••1234",
        currency: "USD",
        latestBalanceMinorUnits: null,
        latestBalanceDate: null,
        latestBalanceAt: null,
      },
    ]);

    // Namespaced fallback identifiers prevent two banks with proprietary id "12345" from colliding,
    // and accounts with ONLY a volatile uid (no stable id) are skipped!
    const makeBankSessionFetcher = (bankName: string) =>
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.endsWith("/sessions")) {
          return jsonResponse({
            session_id: `sess-${bankName}`,
            aspsp: { name: bankName, country: "GB" },
            psu_type: "business",
            access: { valid_until: "2026-06-30T11:55:00.000Z" },
            accounts: [
              {
                uid: `uid-${bankName}-1`,
                account_id: { other: { identification: "12345", scheme_name: "OTHER" } },
                currency: "GBP",
                details: "Operating",
              },
              {
                uid: `uid-${bankName}-volatile-only`,
                currency: "GBP",
                details: "No Stable ID",
              },
            ],
          });
        }
        return jsonResponse({ balances: [] });
      });
    const bankA = await connector.completeAuthorization(
      {
        code: "c-a",
        expectedInstitutionId: "BankA",
        expectedCountryCode: "GB",
        expectedPsuType: "business",
      },
      makeBankSessionFetcher("BankA"),
      fixedNow,
    );
    const bankB = await connector.completeAuthorization(
      {
        code: "c-b",
        expectedInstitutionId: "BankB",
        expectedCountryCode: "GB",
        expectedPsuType: "business",
      },
      makeBankSessionFetcher("BankB"),
      fixedNow,
    );
    expect(bankA.accounts).toHaveLength(1);
    expect(bankB.accounts).toHaveLength(1);
    expect(bankA.accounts[0]?.externalAccountId).not.toBe(bankB.accounts[0]?.externalAccountId);

    // Missing aspsp, null psu_type, mismatched psu_type, date-only valid_until, or already-expired valid_until MUST fail AND revoke!
    for (const badSession of [
      {
        session_id: "sess-bad-psu",
        aspsp: { name: "Revolut", country: "GB" },
        psu_type: "personal",
        access: { valid_until: "2026-06-30T11:55:00.000Z" },
        accounts: [{ uid: "u1", identification_hash: "h1", currency: "GBP" }],
      },
      {
        session_id: "sess-null-psu",
        aspsp: { name: "Revolut", country: "GB" },
        psu_type: null,
        access: { valid_until: "2026-06-30T11:55:00.000Z" },
        accounts: [{ uid: "u1", identification_hash: "h1", currency: "GBP" }],
      },
      {
        session_id: "sess-missing-aspsp",
        psu_type: "business",
        access: { valid_until: "2026-06-30T11:55:00.000Z" },
        accounts: [{ uid: "u1", identification_hash: "h1", currency: "GBP" }],
      },
      {
        session_id: "sess-bad-expiry",
        aspsp: { name: "Revolut", country: "GB" },
        psu_type: "business",
        access: { valid_until: "bogus" },
        accounts: [{ uid: "u1", identification_hash: "h1", currency: "GBP" }],
      },
      {
        session_id: "sess-date-only-expiry",
        aspsp: { name: "Revolut", country: "GB" },
        psu_type: "business",
        access: { valid_until: "2026-06-30" },
        accounts: [{ uid: "u1", identification_hash: "h1", currency: "GBP" }],
      },
      {
        session_id: "sess-already-expired",
        aspsp: { name: "Revolut", country: "GB" },
        psu_type: "business",
        access: { valid_until: "2026-03-31T23:59:59.000Z" },
        accounts: [{ uid: "u1", identification_hash: "h1", currency: "GBP" }],
      },
    ]) {
      const revoked: string[] = [];
      const badMetaFetcher = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "POST" && url.pathname === "/sessions")
          return jsonResponse(badSession);
        if (init?.method === "DELETE" && url.pathname.startsWith("/sessions/")) {
          revoked.push(url.pathname.slice("/sessions/".length));
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected: ${init?.method} ${url.toString()}`);
      });
      await expect(
        connector.completeAuthorization(
          {
            code: "c-bad",
            expectedInstitutionId: "Revolut",
            expectedCountryCode: "GB",
            expectedPsuType: "business",
          },
          badMetaFetcher,
          fixedNow,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(revoked).toEqual([badSession.session_id]);
    }

    // Supported European non-GBP/EUR/USD currencies (e.g. SEK) are authorised cleanly
    const sekFetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST" && url.pathname === "/sessions") {
        return jsonResponse({
          session_id: "sess-sek-1",
          aspsp: { name: "SEB", country: "SE" },
          psu_type: "business",
          access: { valid_until: "2026-06-30T11:55:00.000Z" },
          accounts: [{ uid: "uid-sek", identification_hash: "h-sek", currency: "SEK" }],
        });
      }
      if (init?.method === "GET" && url.pathname === "/accounts/uid-sek/balances") {
        return jsonResponse({ balances: [] });
      }
      throw new Error(`Unexpected: ${init?.method} ${url.toString()}`);
    });
    const sekResult = await connector.completeAuthorization(
      { code: "code-sek", expectedInstitutionId: "SEB", expectedCountryCode: "SE" },
      sekFetcher,
      fixedNow,
    );
    expect(sekResult.accounts.map((a) => a.currency)).toEqual(["SEK"]);

    // Non-kernel unsupported currency only -> MUST fail with unsupported_accounts AND revoke the newly created session!
    const revokedOnReject: string[] = [];
    const unsupportedFetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST" && url.pathname === "/sessions") {
        return jsonResponse({
          session_id: "sess-orphan-1",
          aspsp: { name: "SEB", country: "SE" },
          psu_type: "business",
          access: { valid_until: "2026-06-30T11:55:00.000Z" },
          accounts: [{ uid: "uid-ugx", identification_hash: "h-ugx", currency: "UGX" }],
        });
      }
      if (init?.method === "DELETE" && url.pathname === "/sessions/sess-orphan-1") {
        revokedOnReject.push("sess-orphan-1");
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected: ${init?.method} ${url.toString()}`);
    });
    await expect(
      connector.completeAuthorization(
        { code: "code-ugx", expectedInstitutionId: "SEB", expectedCountryCode: "SE" },
        unsupportedFetcher,
        fixedNow,
      ),
    ).rejects.toMatchObject({ code: "validation", reason: "unsupported_accounts" });
    expect(revokedOnReject).toEqual(["sess-orphan-1"]);
  });

  it("requires stable entry_reference, ignores out-of-window malformed rows, sets balanceAfter to null, stamps observation after transactions, preserves unresolvedFromDate on restricted history, bisects heavy pagination, and redacts raw provider errors", async () => {
    const callOrder: string[] = [];
    let tick = 0;
    const advancingNow = () => new Date(Date.parse("2026-04-01T12:00:00.000Z") + ++tick * 1000);
    let lastTxTimeIso = "";

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transactions")) {
        const cont = url.searchParams.get("continuation_key");
        callOrder.push(`tx:${cont ?? "p1"}`);
        lastTxTimeIso = advancingNow().toISOString();
        if (!cont) {
          return jsonResponse({
            continuation_key: "page-2-token",
            transactions: [
              {
                entry_reference: "er-in-1",
                status: "BOOK",
                booking_date: "2026-03-15",
                credit_debit_indicator: "CRDT",
                transaction_amount: { currency: "GBP", amount: "900719925474099.55" },
                debtor: { name: "Enterprise Client Ltd" },
                remittance_information: ["INV-2026-001"],
                balance_after_transaction: { currency: "GBP", amount: "900719925474099.55" },
              },
              {
                entry_reference: "er-pending",
                status: "PDNG",
                booking_date: "2026-03-16",
                credit_debit_indicator: "DBIT",
                transaction_amount: { currency: "GBP", amount: "12.00" },
              },
              // Malformed transaction BEFORE window.fromDate with MISSING status: MUST be ignored without expanding unresolvedFromDate!
              {
                booking_date: "2025-01-01",
                credit_debit_indicator: "DBIT",
                transaction_amount: { currency: "GBP", amount: "10.125" },
              },
              // Malformed transaction AFTER window.toDate with MISSING status: MUST also be ignored!
              {
                booking_date: "2026-04-10",
                credit_debit_indicator: "DBIT",
                transaction_amount: { currency: "GBP", amount: "bad" },
              },
            ],
          });
        }
        return jsonResponse({
          continuation_key: null,
          transactions: [
            {
              entry_reference: "er-out-2",
              status: "BOOK",
              booking_date: "2026-03-20",
              credit_debit_indicator: "DBIT",
              transaction_amount: { currency: "GBP", amount: "45.5000" },
              creditor: { name: "Cloud Host" },
              reference_number: "REF-88",
            },
            // Missing entry_reference (only volatile transaction_id present) MUST be skipped + mark unresolvedFromDate!
            {
              transaction_id: "volatile-id-only",
              status: "BOOK",
              booking_date: "2026-03-22",
              credit_debit_indicator: "DBIT",
              transaction_amount: { currency: "GBP", amount: "15.00" },
              creditor: { name: "Unstable Ref" },
            },
          ],
        });
      }
      if (url.pathname.endsWith("/balances")) {
        callOrder.push("balances");
        return jsonResponse({
          balances: [
            {
              balance_type: "ITBD",
              reference_date: "2026-04-01",
              balance_amount: { currency: "GBP", amount: "500.00" },
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url.toString()}`);
    });

    const result = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-31" },
      fetcher,
      advancingNow,
    );

    expect(callOrder).toEqual(["tx:p1", "tx:page-2-token", "balances"]);
    expect(result.transactions).toEqual([
      {
        externalId: "er-in-1",
        completedDate: "2026-03-15",
        bookedAt: null,
        amount: { currency: "GBP", minorUnits: 90_071_992_547_409_955n },
        description: "Enterprise Client Ltd",
        reference: "INV-2026-001",
        balanceAfter: null,
      },
      {
        externalId: "er-out-2",
        completedDate: "2026-03-20",
        bookedAt: null,
        amount: { currency: "GBP", minorUnits: -4_550n },
        description: "Cloud Host",
        reference: "REF-88",
        balanceAfter: null,
      },
    ]);
    expect(result.latestBalanceMinorUnits).toBe(50_000n);
    // Balance observation timestamp MUST be strictly after the final transaction fetch tick
    expect(result.latestBalanceAt).toBeTruthy();
    if (!result.latestBalanceAt) throw new Error("Expected latestBalanceAt");
    expect(result.latestBalanceAt > lastTxTimeIso).toBe(true);
    // Out-of-window 2025-01-01 row MUST NOT pull unresolvedFromDate back; only the in-window 2026-03-22 row marks it!
    expect(result.unresolvedFromDate).toBe("2026-03-22");
    expect(result.warnings).toHaveLength(1);

    // WRONG_TRANSACTIONS_PERIOD passes date_from with strategy=longest first, then longest-only, and ALWAYS preserves unresolvedFromDate!
    const periodUrls: string[] = [];
    const periodFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transactions")) {
        periodUrls.push(url.search);
        if (url.searchParams.get("date_from")) {
          return jsonResponse({ error: "WRONG_TRANSACTIONS_PERIOD" }, 422);
        }
        return jsonResponse({
          transactions: [
            {
              entry_reference: "er-longest-1",
              status: "BOOK",
              booking_date: "2026-03-25",
              credit_debit_indicator: "DBIT",
              transaction_amount: { currency: "GBP", amount: "10.00" },
              creditor: { name: "Coffee" },
            },
          ],
        });
      }
      return jsonResponse({ balances: [] });
    });
    const fallbackResult = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2025-04-01", toDate: "2026-03-31" },
      periodFetcher,
    );
    expect(periodUrls[0]).toContain("date_from=2025-04-01");
    expect(periodUrls[1]).toContain("strategy=longest");
    expect(periodUrls[1]).toContain("date_from=2025-04-01");
    expect(periodUrls[2]).toContain("strategy=longest");
    expect(periodUrls[2]).not.toContain("date_from");
    expect(fallbackResult.transactions).toHaveLength(1);
    expect(fallbackResult.unresolvedFromDate).toBe("2025-04-01");

    // Heavy pagination switches from multi-day probe to bounded 7-day / 1-day chunks, committing completed earlier days and returning nextResumeDate for forward progress
    const smallCapConnector = createEnableBankingConnector({ ...TEST_CONFIG, maxPagesPerSync: 8 });
    const paginatedFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transactions")) {
        const from = url.searchParams.get("date_from") ?? "";
        const to = url.searchParams.get("date_to") ?? "";
        const cont = url.searchParams.get("continuation_key");
        const days = Math.round(
          (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
        );
        if (days > 5) {
          return jsonResponse({
            continuation_key: cont ? `next-${cont}` : "p2",
            transactions: [],
          });
        }
        return jsonResponse({
          continuation_key: null,
          transactions: [
            {
              entry_reference: `er-${from}-${to}`,
              status: "BOOK",
              booking_date: from,
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "10.00" },
              debtor: { name: "Chunk Client" },
            },
          ],
        });
      }
      return jsonResponse({ balances: [] });
    });
    const bisected = await smallCapConnector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-10" },
      paginatedFetcher,
    );
    expect(bisected.transactions.map((t) => t.externalId)).toEqual([
      "er-2026-03-01-2026-03-01",
      "er-2026-03-02-2026-03-02",
      "er-2026-03-03-2026-03-03",
      "er-2026-03-04-2026-03-04",
    ]);
    expect(bisected.nextResumeDate).toBe("2026-03-05");
    expect(bisected.unresolvedFromDate).toBe("2026-03-05");

    // Long entry_reference (>200 chars) sharing first 200 chars MUST NOT be truncated into duplicates!
    const longPrefix = "REF-".padEnd(210, "A");
    const longRefFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/transactions")) {
        return jsonResponse({
          transactions: [
            {
              entry_reference: `${longPrefix}-1`,
              status: "BOOK",
              booking_date: "2026-03-10",
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "10.00" },
            },
            {
              entry_reference: `${longPrefix}-2`,
              status: "BOOK",
              booking_date: "2026-03-10",
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "10.00" },
            },
          ],
        });
      }
      return jsonResponse({ balances: [] });
    });
    const longRefRes = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-31" },
      longRefFetcher,
    );
    expect(longRefRes.transactions.map((tx) => tx.externalId)).toEqual([
      `${longPrefix}-1`,
      `${longPrefix}-2`,
    ]);

    // Non-string continuation_key MUST NOT silently mark pagination complete!
    const badContFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/transactions")) {
        return jsonResponse({ continuation_key: 123, transactions: [] });
      }
      return jsonResponse({ balances: [] });
    });
    const badContRes = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-31" },
      badContFetcher,
    );
    expect(badContRes.unresolvedFromDate).toBe("2026-03-01");
    expect(badContRes.warnings?.[0]).toMatch(/invalid pagination metadata/i);

    // Concentrated Day 1 (13 pages on day 1 within default 50-page budget) splits to 1-day chunk and completes!
    const heavyDay1Fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transactions")) {
        const from = url.searchParams.get("date_from") ?? "";
        const to = url.searchParams.get("date_to") ?? "";
        const pageNum = Number(url.searchParams.get("continuation_key") ?? "1");
        if (from <= "2026-03-01" && to >= "2026-03-01" && pageNum < 13) {
          return jsonResponse({
            continuation_key: String(pageNum + 1),
            transactions: [
              {
                entry_reference: `er-d1-p${pageNum}`,
                status: "BOOK",
                booking_date: "2026-03-01",
                credit_debit_indicator: "CRDT",
                transaction_amount: { currency: "GBP", amount: "1.00" },
              },
            ],
          });
        }
        return jsonResponse({
          continuation_key: null,
          transactions:
            from <= "2026-03-01" && to >= "2026-03-01"
              ? [
                  {
                    entry_reference: "er-d1-p13",
                    status: "BOOK",
                    booking_date: "2026-03-01",
                    credit_debit_indicator: "CRDT",
                    transaction_amount: { currency: "GBP", amount: "1.00" },
                  },
                ]
              : [],
        });
      }
      return jsonResponse({ balances: [] });
    });
    const day1Res = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-10" },
      heavyDay1Fetcher,
    );
    expect(day1Res.transactions).toHaveLength(13);
    expect(day1Res.unresolvedFromDate).toBeUndefined();

    // Dense Day 1 (40 pages on 1 March within default 50-page budget): Run 1 hits budget after probes
    // and returns nextResumeDate = 2026-03-01; Run 2 with resumingBackfill=true gives 1 March full 50-page budget!
    const dense40Fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transactions")) {
        const from = url.searchParams.get("date_from") ?? "";
        const to = url.searchParams.get("date_to") ?? "";
        const pageNum = Number(url.searchParams.get("continuation_key") ?? "1");
        if (from <= "2026-03-01" && to >= "2026-03-01" && pageNum < 40) {
          return jsonResponse({
            continuation_key: String(pageNum + 1),
            transactions: [
              {
                entry_reference: `er-d40-p${pageNum}`,
                status: "BOOK",
                booking_date: "2026-03-01",
                credit_debit_indicator: "CRDT",
                transaction_amount: { currency: "GBP", amount: "1.00" },
              },
            ],
          });
        }
        return jsonResponse({
          continuation_key: null,
          transactions:
            from <= "2026-03-01" && to >= "2026-03-01"
              ? [
                  {
                    entry_reference: "er-d40-p40",
                    status: "BOOK",
                    booking_date: "2026-03-01",
                    credit_debit_indicator: "CRDT",
                    transaction_amount: { currency: "GBP", amount: "1.00" },
                  },
                ]
              : [],
        });
      }
      return jsonResponse({ balances: [] });
    });
    const denseRun1 = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-31" },
      dense40Fetcher,
    );
    expect(denseRun1.nextResumeDate).toBe("2026-03-01");
    const denseRun2 = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-31", resumingBackfill: true },
      dense40Fetcher,
    );
    expect(denseRun2.transactions).toHaveLength(40);
    expect(denseRun2.nextResumeDate).toBeUndefined();
    expect(denseRun2.unresolvedFromDate).toBeUndefined();

    // Balance fetch HTTP 429 preserves synced transactions AND emits a warning (partial sync)
    const rateLimitedBalanceFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/transactions")) {
        return jsonResponse({
          transactions: [
            {
              entry_reference: "er-ok-1",
              status: "BOOK",
              booking_date: "2026-03-10",
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "25.00" },
            },
          ],
        });
      }
      return jsonResponse({ error: "RATE_LIMIT" }, 429);
    });
    const partialBalanceRes = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-31" },
      rateLimitedBalanceFetcher,
    );
    expect(partialBalanceRes.transactions).toHaveLength(1);
    expect(partialBalanceRes.warnings?.[0]).toMatch(/Could not refresh the booked balance/i);

    // Transaction fetch HTTP 429 throws BankSyncError with code "rate-limit"
    const rateLimitedTxFetcher = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: "RATE_LIMIT" }, 429),
    );
    await expect(
      connector.syncAccount(
        { sessionId: "sess-1" },
        {
          externalAccountId: "eb:hash:h1",
          externalSubId: "uid-1",
          accountName: "Revolut GBP",
          currency: "GBP",
        },
        { fromDate: "2026-03-01", toDate: "2026-03-31" },
        rateLimitedTxFetcher,
      ),
    ).rejects.toMatchObject({ code: "rate-limit" });

    // Malformed balance responses (HTTP 200 {}, HTTP 200 null, HTTP 204, [null], [{}], [[]], or invalid amount)
    // MUST preserve synced transactions and emit a warning (partial sync) instead of throwing or succeeding silently!
    for (const badBalanceResponse of [
      () => jsonResponse({}),
      () => jsonResponse(null),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ balances: [null] }),
      () => jsonResponse({ balances: [{}] }),
      () => jsonResponse({ balances: [[]] }),
      () =>
        jsonResponse({
          balances: [{ balance_type: "CLBD", balance_amount: { currency: "GBP", amount: "bad" } }],
        }),
      () =>
        jsonResponse({
          balances: [
            {
              balance_type: "CLBD",
              balance_amount: { currency: "GBP", amount: "25.00" },
              reference_date: [],
            },
          ],
        }),
      () =>
        jsonResponse({
          balances: [
            {
              balance_type: "CLBD",
              balance_amount: { currency: "GBP", amount: "25.00" },
              last_change_date_time: [],
            },
          ],
        }),
      () =>
        jsonResponse({
          balances: [
            { balance_type: "CLBD", balance_amount: { currency: "???", amount: "25.00" } },
          ],
        }),
    ]) {
      const malformedBalanceFetcher = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes("/transactions")) {
          return jsonResponse({
            transactions: [
              {
                entry_reference: "er-malformed-bal-1",
                status: "BOOK",
                booking_date: "2026-03-10",
                credit_debit_indicator: "CRDT",
                transaction_amount: { currency: "GBP", amount: "25.00" },
              },
            ],
          });
        }
        return badBalanceResponse();
      });
      const malformedBalRes = await connector.syncAccount(
        { sessionId: "sess-1" },
        {
          externalAccountId: "eb:hash:h1",
          externalSubId: "uid-1",
          accountName: "Revolut GBP",
          currency: "GBP",
        },
        { fromDate: "2026-03-01", toDate: "2026-03-31" },
        malformedBalanceFetcher,
      );
      expect(malformedBalRes.transactions).toHaveLength(1);
      expect(malformedBalRes.warnings?.length).toBeGreaterThan(0);
    }

    // Restricted history with a malformed row on 20 March MUST still start coveredFromDate at 20 March!
    const restrictedMalformedFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transactions")) {
        if (!url.searchParams.get("strategy")) {
          return jsonResponse({ error: "WRONG_TRANSACTIONS_PERIOD" }, 422);
        }
        return jsonResponse({
          transactions: [
            {
              status: "BOOK",
              booking_date: "2026-03-20",
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "7.50" },
            },
            {
              entry_reference: "er-22",
              status: "BOOK",
              booking_date: "2026-03-22",
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "1000.00" },
            },
          ],
        });
      }
      return jsonResponse({ balances: [] });
    });
    const restrictedMalformedRes = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-31" },
      restrictedMalformedFetcher,
    );
    expect(restrictedMalformedRes.coveredFromDate).toBe("2026-03-20");
    expect(restrictedMalformedRes.coveredToDate).toBe("2026-03-31");

    // Completed empty earlier chunk (7 March) followed by restricted-history fallback on 8 March MUST preserve 7 March coverage!
    const emptyThenFallbackFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transactions")) {
        if (url.searchParams.get("date_to") === "2026-03-07") {
          return jsonResponse({ transactions: [] });
        }
        if (!url.searchParams.get("strategy")) {
          return jsonResponse({ error: "WRONG_TRANSACTIONS_PERIOD" }, 422);
        }
        return jsonResponse({
          transactions: [
            {
              entry_reference: "er-08",
              status: "BOOK",
              booking_date: "2026-03-08",
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "25.00" },
            },
          ],
        });
      }
      return jsonResponse({ balances: [] });
    });
    const emptyThenFallbackRes = await connector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-07", toDate: "2026-03-31", resumingBackfill: true },
      emptyThenFallbackFetcher,
    );
    expect(emptyThenFallbackRes.coveredFromDate).toBe("2026-03-07");
    expect(emptyThenFallbackRes.coveredToDate).toBe("2026-03-31");

    // Discarded probe hitting WRONG_TRANSACTIONS_PERIOD + budget cap MUST NOT leak fallbackUsed into subsequent weekly chunks!
    const leakCapConnector = createEnableBankingConnector({ ...TEST_CONFIG, maxPagesPerSync: 12 });
    const leakFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transactions")) {
        const from = url.searchParams.get("date_from") ?? "";
        const to = url.searchParams.get("date_to") ?? "";
        const strategy = url.searchParams.get("strategy");
        const cont = url.searchParams.get("continuation_key");
        // Initial full-month probe triggers WRONG_TRANSACTIONS_PERIOD -> strategy=longest overflows probeCap!
        if (from === "2026-03-01" && to === "2026-03-31" && !strategy) {
          return jsonResponse({ error: "WRONG_TRANSACTIONS_PERIOD" }, 422);
        }
        if (strategy === "longest") {
          return jsonResponse({
            continuation_key: cont ? `next-${cont}` : "p2",
            transactions: [],
          });
        }
        // Subsequent 7-day chunks succeed normally in 1 page each!
        return jsonResponse({
          continuation_key: null,
          transactions: [
            {
              entry_reference: `er-week-${from}`,
              status: "BOOK",
              booking_date: from,
              credit_debit_indicator: "CRDT",
              transaction_amount: { currency: "GBP", amount: "10.00" },
            },
          ],
        });
      }
      return jsonResponse({ balances: [] });
    });
    const noLeakRes = await leakCapConnector.syncAccount(
      { sessionId: "sess-1" },
      {
        externalAccountId: "eb:hash:h1",
        externalSubId: "uid-1",
        accountName: "Revolut GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-01", toDate: "2026-03-31" },
      leakFetcher,
    );
    // Must process ALL 5 weekly chunks covering the entire month instead of stopping after week 1!
    expect(noLeakRes.transactions.map((tx) => tx.externalId)).toEqual([
      "er-week-2026-03-01",
      "er-week-2026-03-08",
      "er-week-2026-03-15",
      "er-week-2026-03-22",
      "er-week-2026-03-29",
    ]);
    expect(noLeakRes.nextResumeDate).toBeUndefined();

    // Non-JSON / HTML error body MUST NOT leak response body text into the error message
    const htmlFetcher = vi.fn<typeof fetch>(
      async () => new Response("<html>SECRET_GATEWAY_TRACE_XYZ</html>", { status: 200 }),
    );
    try {
      await connector.syncAccount(
        { sessionId: "sess-1" },
        {
          externalAccountId: "eb:hash:h1",
          externalSubId: "uid-1",
          accountName: "Revolut GBP",
          currency: "GBP",
        },
        { fromDate: "2026-03-01", toDate: "2026-03-31" },
        htmlFetcher,
      );
      expect.unreachable("Expected unreadable JSON response to throw");
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("SECRET_GATEWAY_TRACE_XYZ");
      expect(String((error as Error).message)).toMatch(/unreadable response/i);
    }

    // EXPIRED_SESSION maps to auth error
    const expiredFetcher = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: "EXPIRED_SESSION" }, 400),
    );
    await expect(
      connector.syncAccount(
        { sessionId: "sess-expired" },
        {
          externalAccountId: "eb:hash:h1",
          externalSubId: "uid-1",
          accountName: "Revolut GBP",
          currency: "GBP",
        },
        { fromDate: "2026-03-01", toDate: "2026-03-31" },
        expiredFetcher,
      ),
    ).rejects.toMatchObject({ code: "auth", reason: "auth_failed" });
  });
});
