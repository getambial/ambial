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
    expect(synced.warnings).toHaveLength(1);
    expect(synced.unresolvedFromDate).toBe("2026-03-25");
    expect(synced.latestBalanceMinorUnits).toBe(390200n);

    const unauthorized = vi.fn<typeof fetch>(async () => jsonResponse({ error: "invalid" }, 401));
    await expect(
      starlingConnector.validateAndDiscover({ token: "expired" }, unauthorized),
    ).rejects.toMatchObject({ code: "auth" });
  });
});

describe("Stripe API connector", () => {
  it("classifies standalone stripe_fee into fees (not refunds), quarantines unsupported categories and manual payouts, and enforces item-level gross - fee = net", async () => {
    await expect(
      stripeConnector.validateAndDiscover({ token: "sk_live_full_key" }),
    ).rejects.toBeInstanceOf(BankSyncError);

    const emptyBal = await stripeConnector.validateAndDiscover(
      { token: "rk_test_empty" },
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.endsWith("/account")) return jsonResponse({ id: "acct_test_123" });
        return jsonResponse({ available: [], pending: [] });
      }),
      "EUR",
    );
    expect(emptyBal.displayName).toBe("Stripe (Test)");
    expect(emptyBal.principalId).toBe("stripe:test:acct_test_123");
    expect(emptyBal.accounts[0]?.currency).toBe("EUR");

    const requestedBalanceTxnsFor: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/balance")) {
        return jsonResponse({ available: [{ currency: "gbp", amount: 5000 }] });
      }
      if (url.includes("/payouts?")) {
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
            },
            // Contains an unsupported `reserve` movement -> quarantined for manual reconciliation
            {
              id: "po_reserve",
              amount: 5000,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
              automatic: true,
            },
            // Manual payout (`automatic: false`) -> skipped without fetching balance_transactions
            {
              id: "po_manual",
              amount: 2500,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-09T00:00:00Z") / 1000),
              status: "paid",
              automatic: false,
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

    expect(requestedBalanceTxnsFor).toEqual(["po_standalone_fee", "po_reserve"]);
    expect(synced.batches).toHaveLength(1);
    expect(synced.batches[0]).toMatchObject({
      payoutId: "po_standalone_fee",
      grossSalesMinorUnits: 10000n,
      refundsMinorUnits: 0n,
      feesMinorUnits: 300n,
      netMinorUnits: 9700n,
    });
    expect(synced.skippedWarnings).toHaveLength(2);
    expect(synced.skippedWarnings?.some((w) => w.includes("reserve"))).toBe(true);
    expect(synced.skippedWarnings?.some((w) => w.includes("manual Stripe payout"))).toBe(true);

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
});

describe("Shared wallet key filter encoding", () => {
  it("matches canonical 3-part provider keys and legacy 2-part keys", () => {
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
  });
});
