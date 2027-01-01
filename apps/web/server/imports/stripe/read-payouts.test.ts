import { describe, expect, it } from "vitest";
import { readStripePayoutReconciliation } from "./read-payouts";

const headers = [
  "automatic_payout_id",
  "automatic_payout_effective_at",
  "balance_transaction_id",
  "created",
  "reporting_category",
  "currency",
  "gross",
  "fee",
  "net",
  "description",
];

function csv(rows: string[][], cols = headers) {
  return [cols, ...rows]
    .map((r) => r.map((v) => `"${v.replaceAll('"', '""')}"`).join(","))
    .join("\r\n");
}

describe("Stripe itemized payout reconciliation CSV reader", () => {
  it("groups charges, refunds and fees by automatic_payout_id using exact bigint math", () => {
    const input = csv([
      [
        "po_1001",
        "2026-11-12 00:00:00",
        "txn_1",
        "2026-11-10 10:15:00",
        "charge",
        "gbp",
        "100.00",
        "1.70",
        "98.30",
        "Pro Plan",
      ],
      [
        "po_1001",
        "2026-11-12 00:00:00",
        "txn_2",
        "2026-11-10 14:20:00",
        "charge",
        "gbp",
        "20.00",
        "0.50",
        "19.50",
        "Add-on",
      ],
      [
        "po_1001",
        "2026-11-12 00:00:00",
        "txn_3",
        "2026-11-11 09:00:00",
        "refund",
        "gbp",
        "-19.00",
        "0.00",
        "-19.00",
        "Refund",
      ],
      [
        "po_1001",
        "2026-11-12 00:00:00",
        "txn_4",
        "2026-11-11 11:00:00",
        "fee",
        "gbp",
        "0.00",
        "2.00",
        "-2.00",
        "Radar fee",
      ],
      [
        "po_1001",
        "2026-11-12 00:00:00",
        "txn_p",
        "2026-11-12 00:00:00",
        "payout",
        "gbp",
        "-96.80",
        "0.00",
        "-96.80",
        "STRIPE PAYOUT",
      ],
    ]);
    const batches = readStripePayoutReconciliation(input);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      payoutId: "po_1001",
      payoutDate: "2026-11-12",
      currency: "GBP",
      grossSalesMinorUnits: 12000n,
      refundsMinorUnits: 1900n,
      feesMinorUnits: 420n,
      netMinorUnits: 9680n,
      transactionCount: 4,
    });
  });

  it("supports automatic_payout_effective_at_utc and created_utc column aliases", () => {
    const altHeaders = headers.map((h) =>
      h === "automatic_payout_effective_at"
        ? "automatic_payout_effective_at_utc"
        : h === "created"
          ? "created_utc"
          : h,
    );
    const input = csv(
      [
        [
          "po_eur",
          "2026-11-14T00:00:00Z",
          "txn_e1",
          "2026-11-13T12:00:00Z",
          "charge",
          "eur",
          "50.00",
          "1.25",
          "48.75",
          "EU sub",
        ],
      ],
      altHeaders,
    );
    const batches = readStripePayoutReconciliation(input);
    expect(batches[0]).toMatchObject({
      payoutId: "po_eur",
      payoutDate: "2026-11-14",
      currency: "EUR",
      netMinorUnits: 4875n,
    });
  });

  it("rejects rows where gross minus fee does not equal net", () => {
    const bad = csv([
      [
        "po_bad",
        "2026-11-12",
        "txn_1",
        "2026-11-10",
        "charge",
        "gbp",
        "100.00",
        "1.70",
        "98.31",
        "Mismatch",
      ],
    ]);
    expect(() => readStripePayoutReconciliation(bad)).toThrow(/gross minus fee/);
  });

  it("supports verified Stripe CSV currencies (JPY, ISK) and rejects unsupported currencies, fractional ISK, duplicate transactions and missing required columns", () => {
    const jpyBatches = readStripePayoutReconciliation(
      csv([
        ["po_jpy", "2026-11-12", "txn_jpy", "2026-11-10", "charge", "jpy", "100", "3", "97", ""],
      ]),
    );
    expect(jpyBatches[0]).toMatchObject({
      payoutId: "po_jpy",
      currency: "JPY",
      grossSalesMinorUnits: 100n,
      feesMinorUnits: 3n,
      netMinorUnits: 97n,
    });
    const iskBatches = readStripePayoutReconciliation(
      csv([
        [
          "po_isk",
          "2026-11-12",
          "txn_isk",
          "2026-11-10",
          "charge",
          "isk",
          "100.00",
          "5.00",
          "95.00",
          "",
        ],
      ]),
    );
    expect(iskBatches[0]).toMatchObject({
      payoutId: "po_isk",
      currency: "ISK",
      grossSalesMinorUnits: 100n,
      feesMinorUnits: 5n,
      netMinorUnits: 95n,
    });
    expect(() =>
      readStripePayoutReconciliation(
        csv([
          [
            "po_isk_bad",
            "2026-11-12",
            "txn_isk_bad",
            "2026-11-10",
            "charge",
            "isk",
            "100.50",
            "5.00",
            "95.50",
            "",
          ],
        ]),
      ),
    ).toThrow(/gross/);
    expect(() =>
      readStripePayoutReconciliation(
        csv([["po_1", "2026-11-12", "txn_1", "2026-11-10", "charge", "ugx", "100", "3", "97", ""]]),
      ),
    ).toThrow(/currency/);
    expect(() =>
      readStripePayoutReconciliation(
        csv([
          [
            "po_1",
            "2026-11-12",
            "txn_dup",
            "2026-11-10",
            "charge",
            "gbp",
            "10.00",
            "0.50",
            "9.50",
            "",
          ],
          [
            "po_1",
            "2026-11-12",
            "txn_dup",
            "2026-11-10",
            "charge",
            "gbp",
            "10.00",
            "0.50",
            "9.50",
            "",
          ],
        ]),
      ),
    ).toThrow(/duplicate balance transaction/);
    expect(() => readStripePayoutReconciliation(csv([["po_1"]], ["automatic_payout_id"]))).toThrow(
      /missing required column/,
    );
  });
});
