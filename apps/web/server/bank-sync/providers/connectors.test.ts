import { describe, expect, it, vi } from "vitest";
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
  it("discovers supported accounts, disambiguates duplicate names, tolerates balance 500s and ignores unsupported currencies", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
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

  it("imports only positive SETTLED items with exact signed bigint minor units and maps 401/403 to auth errors", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/transactions-between")) {
        return jsonResponse({
          feedItems: [
            {
              feedItemUid: "fi-out",
              amount: { currency: "GBP", minorUnits: 4850 },
              direction: "OUT",
              status: "SETTLED",
              settlementTime: "2026-04-05T08:30:00.000Z",
              counterPartyName: "Hetzner Online",
              reference: "INV-99",
            },
            {
              feedItemUid: "fi-negative-magnitude",
              amount: { currency: "GBP", minorUnits: -100 },
              direction: "OUT",
              status: "SETTLED",
              settlementTime: "2026-04-05T09:00:00.000Z",
              counterPartyName: "Corrupt Negative",
            },
            {
              feedItemUid: "fi-pending",
              amount: { currency: "GBP", minorUnits: 1200 },
              direction: "OUT",
              status: "PENDING",
              transactionTime: "2026-04-06T09:00:00.000Z",
              counterPartyName: "Coffee Shop",
            },
            {
              feedItemUid: "fi-declined",
              amount: { currency: "GBP", minorUnits: 500 },
              direction: "OUT",
              status: "DECLINED",
              transactionTime: "2026-04-06T09:10:00.000Z",
            },
            {
              feedItemUid: "fi-in",
              amount: { currency: "GBP", minorUnits: 150000 },
              direction: "IN",
              status: "SETTLED",
              transactionTime: "2026-04-04T12:00:00.000Z",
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
      { fromDate: "2026-04-01", toDate: "2026-04-10" },
      fetcher,
    );

    expect(synced.transactions).toEqual([
      {
        externalId: "fi-in",
        completedDate: "2026-04-04",
        amount: { currency: "GBP", minorUnits: 150000n },
        description: "Acme Client Ltd",
        reference: "INV-001",
        balanceAfter: null,
      },
      {
        externalId: "fi-out",
        completedDate: "2026-04-05",
        amount: { currency: "GBP", minorUnits: -4850n },
        description: "Hetzner Online",
        reference: "INV-99",
        balanceAfter: null,
      },
    ]);
    expect(synced.latestBalanceMinorUnits).toBe(390200n);

    const unauthorized = vi.fn<typeof fetch>(async () => jsonResponse({ error: "invalid" }, 401));
    await expect(
      starlingConnector.validateAndDiscover({ token: "expired" }, unauthorized),
    ).rejects.toMatchObject({ code: "auth" });
  });
});

describe("Stripe API connector", () => {
  it("enforces restricted rk_ keys, uses company default currency when balance is empty, paginates, lowercases categories and skips non-positive payouts", async () => {
    await expect(
      stripeConnector.validateAndDiscover({ token: "sk_live_full_key" }),
    ).rejects.toBeInstanceOf(BankSyncError);

    const emptyBal = await stripeConnector.validateAndDiscover(
      { token: "rk_test_empty" },
      vi.fn<typeof fetch>(async () => jsonResponse({ available: [], pending: [] })),
      "EUR",
    );
    expect(emptyBal.displayName).toBe("Stripe (Test)");
    expect(emptyBal.accounts[0]?.currency).toBe("EUR");

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/balance")) {
        return jsonResponse({ available: [{ currency: "gbp", amount: 5000 }] });
      }
      if (url.includes("/payouts?") && !url.includes("starting_after=")) {
        return jsonResponse({
          data: [
            {
              id: "po_live_1",
              amount: 9630,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
            },
          ],
          has_more: true,
        });
      }
      if (url.includes("starting_after=po_live_1")) {
        return jsonResponse({
          data: [
            {
              id: "po_clawback",
              amount: -500,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-09T00:00:00Z") / 1000),
              status: "paid",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("/balance_transactions?payout=po_live_1")) {
        return jsonResponse({
          data: [
            {
              id: "txn_charge",
              amount: 12000,
              fee: 370,
              net: 11630,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-06T10:00:00Z") / 1000),
              reporting_category: "CHARGE",
              description: "Annual plan",
            },
            {
              id: "txn_refund",
              amount: -2000,
              fee: 0,
              net: -2000,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-07T10:00:00Z") / 1000),
              reporting_category: "Refund",
              description: "Partial refund",
            },
            {
              id: "txn_payout",
              amount: -9630,
              fee: 0,
              net: -9630,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              type: "payout",
              reporting_category: "payout",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("/balance_transactions?payout=po_clawback")) {
        return jsonResponse({
          data: [
            {
              id: "txn_cb",
              amount: -500,
              fee: 0,
              net: -500,
              currency: "gbp",
              created: Math.floor(Date.parse("2026-04-08T10:00:00Z") / 1000),
              reporting_category: "refund",
              description: "Clawback",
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

    expect(synced.batches).toHaveLength(1);
    expect(synced.batches[0]).toMatchObject({
      payoutId: "po_live_1",
      payoutDate: "2026-04-08",
      currency: "GBP",
      grossSalesMinorUnits: 12000n,
      refundsMinorUnits: 2000n,
      feesMinorUnits: 370n,
      netMinorUnits: 9630n,
      transactionCount: 2,
    });
    expect(synced.batches[0]?.items.map((i) => i.reportingCategory)).toEqual(["charge", "refund"]);
    expect(synced.skippedWarnings).toHaveLength(1);

    // Unbounded pagination (> MAX_PAGES) must fail loudly rather than silently truncating
    const infinitePages = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/balance")) return jsonResponse({ available: [] });
      return jsonResponse({
        data: [
          {
            id: `po_${Math.random()}`,
            status: "paid",
            currency: "gbp",
            amount: 100,
            arrival_date: 1775606400,
          },
        ],
        has_more: true,
      });
    });
    await expect(
      stripeConnector.syncPayoutBatches(
        { token: "rk_live_testkey" },
        { fromDate: "2026-04-01", toDate: "2026-04-10" },
        infinitePages,
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Imbalanced payout net vs balance transactions must fail closed
    const mismatched = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/balance")) return jsonResponse({ available: [] });
      if (url.includes("/payouts?")) {
        return jsonResponse({
          data: [
            {
              id: "po_bad",
              amount: 9999,
              currency: "gbp",
              arrival_date: Math.floor(Date.parse("2026-04-08T00:00:00Z") / 1000),
              status: "paid",
            },
          ],
          has_more: false,
        });
      }
      return jsonResponse({
        data: [
          {
            id: "txn_1",
            amount: 10000,
            fee: 200,
            net: 9800,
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
        mismatched,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});
