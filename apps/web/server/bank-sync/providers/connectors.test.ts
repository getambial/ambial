import { describe, expect, it, vi } from "vitest";
import { encodeWalletKey, matchesWalletFilter } from "../../../lib/statement-import";
import { BankSyncError } from "../types";
import { starlingConnector } from "./starling";
import { stripeConnector } from "./stripe";

vi.mock("server-only", () => ({}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Starling Bank connector", () => {
  it("discovers supported accounts, captures optional account holder principal, rejects Stripe keys before HTTP and tolerates balance 500s", async () => {
    const shouldNotBeCalled = vi.fn<typeof fetch>();
    await expect(
      starlingConnector.validateAndDiscover({ token: "rk_live_wrong_provider" }, shouldNotBeCalled),
    ).rejects.toMatchObject({ code: "validation" });
    expect(shouldNotBeCalled).not.toHaveBeenCalled();

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/account-holder")) {
        return jsonResponse({ accountHolderUid: "holder-xyz-1" });
      }
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            {
              accountUid: "acc-111111",
              defaultCategory: "cat-1",
              currency: "GBP",
              name: "",
            },
            {
              accountUid: "acc-222222",
              defaultCategory: "cat-2",
              currency: "GBP",
              name: "",
            },
            {
              accountUid: "acc-aud",
              defaultCategory: "cat-aud",
              currency: "AUD",
              name: "AUD Space",
            },
          ],
        });
      }
      if (url.endsWith("/accounts/acc-111111/balance")) {
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 245050 } });
      }
      if (url.endsWith("/accounts/acc-222222/balance")) {
        return jsonResponse({ error: "temporary" }, 500);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await starlingConnector.validateAndDiscover({ token: "pat-valid" }, fetcher);
    expect(result.displayName).toBe("Starling Bank");
    expect(result.principalId).toBe("starling-holder:holder-xyz-1");
    expect(result.accounts).toHaveLength(2);
    expect(result.accounts[0]).toMatchObject({
      externalAccountId: "acc-111111",
      accountName: "Starling GBP (acc-11)",
      latestBalanceMinorUnits: 245050n,
    });
    expect(result.accounts[1]).toMatchObject({
      externalAccountId: "acc-222222",
      accountName: "Starling GBP (acc-22)",
      latestBalanceMinorUnits: null,
    });
  });

  it("uses settled-transactions-between, catches delayed settlements, enforces both window bounds, flags malformed settled rows and maps 401/403 to auth errors", async () => {
    let requestedFeedUrl = "";
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/settled-transactions-between")) {
        requestedFeedUrl = url;
        return jsonResponse({
          feedItems: [
            // Card transaction created on 1 March, settled 22 days later on 22 March: must be captured!
            {
              feedItemUid: "fi-delayed-settlement",
              amount: { currency: "GBP", minorUnits: 4850 },
              direction: "OUT",
              status: "SETTLED",
              transactionTime: "2026-03-01T08:00:00.000Z",
              settlementTime: "2026-03-22T08:30:00.000Z",
              counterPartyName: "Hotel Delayed Settlement",
              reference: "HTL-99",
            },
            // Settled after window.toDate (2026-03-31): must be excluded by upper date bound!
            {
              feedItemUid: "fi-after-window",
              amount: { currency: "GBP", minorUnits: 1000 },
              direction: "IN",
              status: "SETTLED",
              settlementTime: "2026-04-02T10:00:00.000Z",
              counterPartyName: "Future Row",
            },
            // Malformed SETTLED item (negative magnitude): must emit warning + unresolvedFromDate!
            {
              feedItemUid: "fi-negative-magnitude",
              amount: { currency: "GBP", minorUnits: -100 },
              direction: "OUT",
              status: "SETTLED",
              settlementTime: "2026-03-25T09:00:00.000Z",
              counterPartyName: "Corrupt Negative",
            },
            // Invalid calendar date (2026-02-30) MUST NOT silently roll over to 2026-03-02!
            {
              feedItemUid: "fi-feb-30",
              amount: { currency: "GBP", minorUnits: 500 },
              direction: "OUT",
              status: "SETTLED",
              settlementTime: "2026-02-30T10:00:00.000Z",
              counterPartyName: "Impossible Date",
            },
            // Invalid settlementTime MUST NOT silently fall back to creation time!
            {
              feedItemUid: "fi-bad-settlement-ts",
              amount: { currency: "GBP", minorUnits: 700 },
              direction: "OUT",
              status: "SETTLED",
              transactionTime: "2026-03-01T09:00:00.000Z",
              settlementTime: "not-a-timestamp",
              counterPartyName: "Corrupt Timestamp",
            },
            // Legitimate non-settled rows are ignored cleanly without warnings
            {
              feedItemUid: "fi-pending",
              amount: { currency: "GBP", minorUnits: 1200 },
              direction: "OUT",
              status: "PENDING",
              transactionTime: "2026-03-26T09:00:00.000Z",
              counterPartyName: "Coffee Shop",
            },
            {
              feedItemUid: "fi-in",
              amount: { currency: "GBP", minorUnits: 150000 },
              direction: "IN",
              status: "SETTLED",
              settlementTime: "2026-03-20T12:00:00.000Z",
              counterPartyName: "Acme Client Ltd",
              reference: "INV-001",
            },
          ],
        });
      }
      if (url.endsWith("/balance")) {
        return jsonResponse({ clearedBalance: { currency: "GBP", minorUnits: 390200 } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const synced = await starlingConnector.syncAccount(
      { token: "pat-valid" },
      {
        externalAccountId: "acc-gbp",
        externalSubId: "cat-gbp",
        accountName: "Starling Business GBP",
        currency: "GBP",
      },
      { fromDate: "2026-03-18", toDate: "2026-03-31" },
      fetcher,
    );

    expect(requestedFeedUrl).toContain("/feed/account/acc-gbp/settled-transactions-between?");
    expect(synced.transactions).toEqual([
      {
        externalId: "fi-in",
        completedDate: "2026-03-20",
        bookedAt: "2026-03-20T12:00:00.000Z",
        amount: { currency: "GBP", minorUnits: 150000n },
        description: "Acme Client Ltd",
        reference: "INV-001",
        balanceAfter: null,
      },
      {
        externalId: "fi-delayed-settlement",
        completedDate: "2026-03-22",
        bookedAt: "2026-03-22T08:30:00.000Z",
        amount: { currency: "GBP", minorUnits: -4850n },
        description: "Hotel Delayed Settlement",
        reference: "HTL-99",
        balanceAfter: null,
      },
    ]);
    expect(synced.warnings).toHaveLength(3);
    expect(synced.unresolvedFromDate).toBe("2026-03-18");
    expect(synced.latestBalanceMinorUnits).toBe(390200n);

    const unauthorized = vi.fn<typeof fetch>(async () => jsonResponse({ error: "invalid" }, 401));
    await expect(
      starlingConnector.validateAndDiscover({ token: "expired" }, unauthorized),
    ).rejects.toMatchObject({ code: "auth" });
  });
});

describe("Stripe API connector", () => {
  it("blocks rk_test_ keys by default, paginates payouts, defers in_progress reconciliation, classifies standalone fees, quarantines unsupported categories and resumes on budget exhaustion", async () => {
    await expect(
      stripeConnector.validateAndDiscover({ token: "sk_live_full_key" }),
    ).rejects.toBeInstanceOf(BankSyncError);
    // Test keys are rejected by default so simulated payouts cannot enter real accounting books
    await expect(
      stripeConnector.validateAndDiscover({ token: "rk_test_sandbox_blocked" }),
    ).rejects.toMatchObject({ code: "validation" });

    const emptyBal = await stripeConnector.validateAndDiscover(
      { token: "rk_live_empty" },
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.endsWith("/account")) return jsonResponse({ id: "acct_live_123" });
        return jsonResponse({ available: [], pending: [] });
      }),
      "EUR",
    );
    expect(emptyBal.displayName).toBe("Stripe");
    expect(emptyBal.principalId).toBe("stripe:live:acct_live_123");
    expect(emptyBal.accounts[0]?.currency).toBe("EUR");

    const requestedBalanceTxnsFor: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/balance")) {
        return jsonResponse({ available: [{ currency: "gbp", amount: 5000 }] });
      }
      if (url.includes("/payouts?") && !url.includes("starting_after=")) {
        return jsonResponse({
          data: [
            // Charge £100 + standalone stripe_fee -£3 -> Payout £97 (£100 sales, £0 refunds, £3 fees!)
            {
              id: "po_standalone_fee",
              amount: 9700,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              automatic: true,
              reconciliation_status: "completed",
            },
            // Contains an unsupported `reserve` movement -> quarantined for manual reconciliation
            {
              id: "po_reserve",
              amount: 5000,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              automatic: true,
              reconciliation_status: "completed",
            },
          ],
          has_more: true,
        });
      }
      if (url.includes("starting_after=po_reserve")) {
        return jsonResponse({
          data: [
            // Manual payout (`automatic: false`) -> skipped without fetching balance_transactions
            {
              id: "po_manual",
              amount: 2500,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-09T00:00:00Z") / 1000),
              status: "paid",
              automatic: false,
            },
            // Unknown reconciliation status -> deferred with unresolvedFromDate
            {
              id: "po_unknown_status",
              amount: 1500,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-07T00:00:00Z") / 1000),
              status: "paid",
              automatic: true,
              reconciliation_status: "future_stripe_state",
            },
            // Reconciliation still in progress -> deferred with unresolvedFromDate without fetching balance_transactions
            {
              id: "po_in_progress",
              amount: 4000,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-07T00:00:00Z") / 1000),
              status: "paid",
              automatic: true,
              reconciliation_status: "in_progress",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("payout=po_standalone_fee")) {
        requestedBalanceTxnsFor.push("po_standalone_fee");
        return jsonResponse({
          data: [
            {
              id: "txn_charge",
              amount: 10000,
              fee: 0,
              net: 10000,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-06T10:00:00Z") / 1000),
              reporting_category: "charge",
              description: "Enterprise plan",
            },
            {
              id: "txn_fee",
              amount: -300,
              fee: 0,
              net: -300,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-07T10:00:00Z") / 1000),
              reporting_category: "stripe_fee",
              description: "Billing fee",
            },
            {
              id: "txn_payout",
              amount: -9700,
              fee: 0,
              net: -9700,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              type: "payout",
              reporting_category: "payout",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("payout=po_reserve")) {
        requestedBalanceTxnsFor.push("po_reserve");
        return jsonResponse({
          data: [
            {
              id: "txn_c2",
              amount: 10000,
              fee: 0,
              net: 10000,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-06T10:00:00Z") / 1000),
              reporting_category: "charge",
            },
            {
              id: "txn_res",
              amount: -5000,
              fee: 0,
              net: -5000,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-06T11:00:00Z") / 1000),
              reporting_category: "reserve",
            },
          ],
          has_more: false,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const synced = await stripeConnector.syncPayoutBatches(
      { token: "rk_live_testkey" },
      { fromDate: "2026-04-01", toDate: "2026-04-10" },
      fetcher,
    );

    expect(requestedBalanceTxnsFor).toEqual(["po_reserve", "po_standalone_fee"]);
    expect(synced.batches).toHaveLength(1);
    expect(synced.batches[0]).toMatchObject({
      payoutId: "po_standalone_fee",
      grossSalesMinorUnits: 10000n,
      refundsMinorUnits: 0n,
      feesMinorUnits: 300n,
      netMinorUnits: 9700n,
    });
    expect(synced.skippedWarnings).toHaveLength(4);
    expect(synced.unresolvedFromDate).toBe("2026-04-07");

    // Resumable per-run request budget: 50 payouts stops after 38 on Pass 1, then skips those 38 on Pass 2 -> 50/50 total!
    const manyPayouts = Array.from({ length: 50 }, (_, idx) => ({
      id: `po_b_${String(idx).padStart(2, "0")}`,
      amount: 1000,
      currency: "gbp",
      arrival_date: Math.floor(Date.parse("2026-04-01T00:00:00Z") / 1000) + idx * 86400,
      status: "paid",
      automatic: true,
      reconciliation_status: "completed",
    }));
    const budgetFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/balance"))
        return jsonResponse({ available: [{ currency: "gbp", amount: 0 }] });
      if (url.includes("/payouts?")) return jsonResponse({ data: manyPayouts, has_more: false });
      return jsonResponse({
        data: [
          {
            id: `txn_${url.slice(-5)}`,
            amount: 1000,
            fee: 0,
            net: 1000,
            currency: "gbp",
            created: Math.floor(Date.parse("2026-04-01T00:00:00Z") / 1000),
            reporting_category: "charge",
          },
        ],
        has_more: false,
      });
    });
    const pass1 = await stripeConnector.syncPayoutBatches(
      { token: "rk_live_testkey" },
      { fromDate: "2026-04-01", toDate: "2026-05-30" },
      budgetFetcher,
    );
    expect(pass1.batches.length).toBe(38);
    expect(pass1.budgetExhausted).toBe(true);
    expect(pass1.unresolvedFromDate).toBeTruthy();

    const pass2 = await stripeConnector.syncPayoutBatches(
      { token: "rk_live_testkey" },
      { fromDate: "2026-04-01", toDate: "2026-05-30" },
      budgetFetcher,
      "GBP",
      { skipExistingPayoutIds: new Set(pass1.batches.map((b) => b.payoutId)) },
    );
    expect(pass2.batches.length).toBe(12);
    expect(pass2.budgetExhausted).toBeUndefined();
    expect(pass2.unresolvedFromDate).toBeUndefined();
    expect(pass1.batches.length + pass2.batches.length).toBe(50);

    // Delayed /account response must not inflate /balance observation timestamp during discovery
    let clockMs = Date.parse("2026-04-10T12:00:00.000Z");
    const delayedAcct = await stripeConnector.validateAndDiscover(
      { token: "rk_live_delayed_acct" },
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.endsWith("/balance")) {
          return jsonResponse({ available: [{ currency: "gbp", amount: 1000 }] });
        }
        // Simulate /account finishing after /balance has already completed
        await new Promise((resolve) => setTimeout(resolve, 15));
        clockMs += 9_000;
        return jsonResponse({ id: "acct_live_delayed" });
      }),
      "GBP",
      () => new Date(clockMs),
    );
    expect(delayedAcct.accounts[0]?.latestBalanceAt).toBe("2026-04-10T12:00:00.000Z");

    // Invalid item-level gross - fee !== net must fail closed
    const badRowFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/balance")) return jsonResponse({ available: [] });
      if (url.includes("/payouts?")) {
        return jsonResponse({
          data: [
            {
              id: "po_bad_item",
              amount: 9801,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              automatic: true,
            },
          ],
          has_more: false,
        });
      }
      return jsonResponse({
        data: [
          {
            id: "txn_broken",
            amount: 10000,
            fee: 200,
            net: 9801, // 10000 - 200 !== 9801
            currency: "gbp",
            created: Math.floor(Date.parse("2026-04-06T10:00:00Z") / 1000),
            reporting_category: "charge",
          },
        ],
        has_more: false,
      });
    });
    await expect(
      stripeConnector.syncPayoutBatches(
        { token: "rk_live_testkey" },
        { fromDate: "2026-04-01", toDate: "2026-04-10" },
        badRowFetcher,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("applies verified Stripe currency scaling (ISK 2->0, JPY 0, KWD 3, HUF/TWD/CHF 2) and excludes unsupported or fractional ISK entries", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/balance_transactions?payout=po_isk")) {
        return jsonResponse({
          data: [
            {
              id: "txn_isk_1",
              type: "charge",
              currency: "isk",
              amount: 100000,
              fee: 5000,
              net: 95000,
              created: Math.floor(Date.parse("2026-04-07T10:00:00Z") / 1000),
              description: "Icelandic invoice",
              reporting_category: "charge",
            },
            {
              id: "txn_isk_payout",
              type: "payout",
              currency: "isk",
              amount: -95000,
              fee: 0,
              net: -95000,
              created: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              reporting_category: "payout",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("/balance_transactions?payout=po_jpy")) {
        return jsonResponse({
          data: [
            {
              id: "txn_jpy_1",
              type: "charge",
              currency: "jpy",
              amount: 15000,
              fee: 540,
              net: 14460,
              created: Math.floor(Date.parse("2026-04-07T10:00:00Z") / 1000),
              description: "Tokyo client",
              reporting_category: "charge",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("/balance_transactions?payout=po_kwd")) {
        return jsonResponse({
          data: [
            {
              id: "txn_kwd_1",
              type: "charge",
              currency: "kwd",
              amount: 12345,
              fee: 345,
              net: 12000,
              created: Math.floor(Date.parse("2026-04-07T10:00:00Z") / 1000),
              description: "Kuwait client",
              reporting_category: "charge",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("/balance")) {
        return jsonResponse({
          available: [
            { currency: "gbp", amount: 5000 },
            { currency: "isk", amount: 100000 }, // 1000 ISK (Stripe sends 2-decimal scale)
            { currency: "jpy", amount: 15000 }, // 15000 JPY (0-decimal)
            { currency: "kwd", amount: 12345 }, // 12.345 KWD (3-decimal)
            { currency: "huf", amount: 250000 }, // 2500.00 HUF (2-decimal)
            { currency: "twd", amount: 30000 }, // 300.00 TWD (2-decimal)
            { currency: "chf", amount: 4000 }, // 40.00 CHF (2-decimal)
            { currency: "ugx", amount: 50000 }, // Non-kernel currency -> excluded
          ],
          pending: [],
        });
      }
      if (url.includes("/payouts")) {
        return jsonResponse({
          data: [
            {
              id: "po_isk",
              amount: 95000,
              currency: "isk",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              reconciliation_status: "completed",
            },
            {
              id: "po_jpy",
              amount: 14460,
              currency: "jpy",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              reconciliation_status: "completed",
            },
            {
              id: "po_kwd",
              amount: 12000,
              currency: "kwd",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              reconciliation_status: "completed",
            },
            {
              id: "po_ugx",
              amount: 50000,
              currency: "ugx",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              reconciliation_status: "completed",
            },
          ],
          has_more: false,
        });
      }
      return jsonResponse({ id: "acct_123" });
    });

    const discovered = await stripeConnector.validateAndDiscover(
      { token: "rk_live_testkey" },
      fetcher,
      "GBP",
    );
    expect(discovered.accounts.map((a) => [a.currency, a.latestBalanceMinorUnits])).toEqual([
      ["GBP", 5000n],
      ["ISK", 1000n],
      ["JPY", 15000n],
      ["KWD", 12345n],
      ["HUF", 250000n],
      ["TWD", 30000n],
      ["CHF", 4000n],
    ]);

    const synced = await stripeConnector.syncPayoutBatches(
      { token: "rk_live_testkey" },
      { fromDate: "2026-04-01", toDate: "2026-04-10" },
      fetcher,
    );
    expect(synced.batches).toHaveLength(3);
    expect(synced.batches[0]).toMatchObject({
      payoutId: "po_isk",
      currency: "ISK",
      grossSalesMinorUnits: 1000n,
      feesMinorUnits: 50n,
      netMinorUnits: 950n,
    });
    expect(synced.batches[1]).toMatchObject({
      payoutId: "po_jpy",
      currency: "JPY",
      grossSalesMinorUnits: 15000n,
      feesMinorUnits: 540n,
      netMinorUnits: 14460n,
    });
    expect(synced.batches[2]).toMatchObject({
      payoutId: "po_kwd",
      currency: "KWD",
      grossSalesMinorUnits: 12345n,
      feesMinorUnits: 345n,
      netMinorUnits: 12000n,
    });

    // Fractional ISK subunits fail closed during payout sync rather than silently rounding
    const fractionalIskFetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/payouts")) {
        return jsonResponse({
          data: [
            {
              id: "po_isk_frac",
              amount: 95050, // 950.50 ISK -> not exact integer ISK
              currency: "isk",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              reconciliation_status: "completed",
            },
          ],
          has_more: false,
        });
      }
      return jsonResponse({ id: "acct_isk_frac" });
    });
    const fractionalSynced = await stripeConnector.syncPayoutBatches(
      { token: "rk_live_testkey" },
      { fromDate: "2026-04-01", toDate: "2026-04-10" },
      fractionalIskFetcher,
    );
    expect(fractionalSynced.batches).toEqual([]);
    expect(fractionalSynced.skippedWarnings).toEqual([
      expect.stringMatching(/po_isk_frac.*fractional subunit/i),
    ]);

    // Non-kernel-only Stripe account must not fabricate a timestamped zero GBP balance observation
    const unsupportedOnlyFetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/balance")) {
        return jsonResponse({
          available: [{ currency: "ugx", amount: 100000 }],
          pending: [],
        });
      }
      return jsonResponse({ id: "acct_ugx" });
    });
    const unsupportedDiscovered = await stripeConnector.validateAndDiscover(
      { token: "rk_live_testkey" },
      unsupportedOnlyFetcher,
      "GBP",
    );
    expect(unsupportedDiscovered.accounts).toEqual([
      expect.objectContaining({
        currency: "GBP",
        latestBalanceMinorUnits: null,
        latestBalanceAt: null,
      }),
    ]);

    // Fractional ISK in available MUST NOT be overwritten with fabricated 0n from pending
    const fractionalBalanceFetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/balance")) {
        return jsonResponse({
          available: [{ currency: "isk", amount: 10050 }],
          pending: [{ currency: "isk", amount: 0 }],
        });
      }
      return jsonResponse({ id: "acct_isk_pending" });
    });
    const fractionalDiscovered = await stripeConnector.validateAndDiscover(
      { token: "rk_live_testkey" },
      fractionalBalanceFetcher,
      "GBP",
    );
    expect(fractionalDiscovered.accounts).toEqual([
      expect.objectContaining({
        currency: "ISK",
        latestBalanceMinorUnits: null,
        latestBalanceAt: null,
      }),
    ]);

    // Malformed empty `{}` balance response without available/pending arrays must NOT synthesise 0n
    const malformedBalanceFetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/balance")) {
        return jsonResponse({});
      }
      return jsonResponse({ id: "acct_malformed" });
    });
    const malformedDiscovered = await stripeConnector.validateAndDiscover(
      { token: "rk_live_testkey" },
      malformedBalanceFetcher,
      "GBP",
    );
    expect(malformedDiscovered.accounts).toEqual([
      expect.objectContaining({
        currency: "GBP",
        latestBalanceMinorUnits: null,
        latestBalanceAt: null,
      }),
    ]);

    // Pending-only response missing `available` array must NOT synthesise a timestamped 0n GBP balance
    const pendingOnlyMalformedFetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/balance")) {
        return jsonResponse({
          pending: [{ currency: "gbp", amount: 1234 }],
        });
      }
      return jsonResponse({ id: "acct_pending_only" });
    });
    const pendingOnlyDiscovered = await stripeConnector.validateAndDiscover(
      { token: "rk_live_testkey" },
      pendingOnlyMalformedFetcher,
      "GBP",
    );
    expect(pendingOnlyDiscovered.accounts).toEqual([
      expect.objectContaining({
        currency: "GBP",
        latestBalanceMinorUnits: null,
        latestBalanceAt: null,
      }),
    ]);

    // Malformed entries inside `available` (missing currency, null element, or unattributable
    // bucket alongside a valid entry) must fail closed without throwing or fabricating 0n.
    for (const balancePayload of [
      {
        available: [{ amount: 5500 }],
        pending: [{ currency: "gbp", amount: 1234 }],
      },
      {
        available: [null],
        pending: [{ currency: "gbp", amount: 1234 }],
      },
      {
        available: [{ currency: "gbp", amount: 1000 }, { amount: 5500 }],
        pending: [],
      },
    ]) {
      const badEntryFetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/balance")) return jsonResponse(balancePayload);
        return jsonResponse({ id: "acct_bad_entry" });
      });
      const badEntryDiscovered = await stripeConnector.validateAndDiscover(
        { token: "rk_live_testkey" },
        badEntryFetcher,
        "GBP",
      );
      expect(badEntryDiscovered.accounts).toEqual([
        expect.objectContaining({
          currency: "GBP",
          latestBalanceMinorUnits: null,
          latestBalanceAt: null,
        }),
      ]);
    }
  });

  it("matches Starling cleared balances even when raw account currency is lowercase", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/accounts")) {
        return jsonResponse({
          accounts: [
            {
              accountUid: "acc-lower",
              defaultCategory: "cat-lower",
              currency: "gbp",
              name: "Lowercase GBP",
            },
          ],
        });
      }
      if (url.endsWith("/balance")) {
        return jsonResponse({
          clearedBalance: { currency: "GBP", minorUnits: 42000 },
        });
      }
      return jsonResponse({});
    });
    const discovered = await starlingConnector.validateAndDiscover(
      { token: "starling-token" },
      fetcher,
    );
    expect(discovered.accounts).toEqual([
      expect.objectContaining({
        currency: "GBP",
        latestBalanceMinorUnits: 42000n,
      }),
    ]);
  });
});

describe("Shared wallet key filter encoding", () => {
  it("matches durable walletId, linked sources, canonical 3-part provider keys, and legacy 2-part keys", () => {
    const key = encodeWalletKey({ provider: "starling", account: "Business", currency: "GBP" });
    expect(
      matchesWalletFilter(key, { provider: "starling", account: "Business", currency: "GBP" }),
    ).toBe(true);
    expect(
      matchesWalletFilter(key, { provider: "revolut", account: "Business", currency: "GBP" }),
    ).toBe(false);
    expect(
      matchesWalletFilter(JSON.stringify(["Business", "GBP"]), {
        provider: "starling",
        account: "Business",
        currency: "GBP",
      }),
    ).toBe(true);
    const idKey = encodeWalletKey({
      walletId: "wal_abc123",
      provider: "starling",
      account: "Business",
      currency: "GBP",
    });
    expect(idKey).toBe("wal_abc123");
    expect(
      matchesWalletFilter("wal_abc123", {
        walletId: "wal_abc123",
        provider: "csv",
        account: "Old CSV",
        currency: "GBP",
      }),
    ).toBe(true);
    expect(
      matchesWalletFilter(JSON.stringify(["csv", "Old CSV", "GBP"]), {
        walletId: "wal_abc123",
        provider: "starling",
        account: "Business",
        currency: "GBP",
        sources: [
          { provider: "csv", account: "Old CSV" },
          { provider: "starling", account: "Business" },
        ],
      }),
    ).toBe(true);
  });
});
