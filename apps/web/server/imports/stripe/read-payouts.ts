import { createHash } from "node:crypto";
import { type Currency, parseMoney, serializeMoney } from "@ambial/core/money";
import { isVerifiedConnectorCurrency } from "@/lib/currencies";
import { CsvError, parse } from "csv-parse/sync";
import { t } from "@/i18n/server";
import type { StripePayoutActivityItem } from "../../../lib/stripe-payouts";

export type ParsedStripePayoutBatch = {
  payoutId: string;
  payoutDate: string;
  currency: Currency;
  grossSalesMinorUnits: bigint;
  refundsMinorUnits: bigint;
  feesMinorUnits: bigint;
  netMinorUnits: bigint;
  transactionCount: number;
  items: StripePayoutActivityItem[];
};

/**
 * Computes a deterministic, order-independent and JSONB-key-order-independent SHA-256 hash
 * for a reconciled Stripe payout batch. Shared across CSV imports and API syncs.
 */
export function canonicalStripeBatchHash(batch: ParsedStripePayoutBatch): string {
  const normalizedItems = [...batch.items]
    .sort((a, b) => a.balanceTransactionId.localeCompare(b.balanceTransactionId))
    .map((item) => ({
      balanceTransactionId: item.balanceTransactionId,
      reportingCategory: item.reportingCategory,
      createdDate: item.createdDate,
      description: item.description,
      gross: { currency: item.gross.currency, minorUnits: item.gross.minorUnits },
      fee: { currency: item.fee.currency, minorUnits: item.fee.minorUnits },
      net: { currency: item.net.currency, minorUnits: item.net.minorUnits },
    }));
  return createHash("sha256")
    .update(
      JSON.stringify({
        payoutId: batch.payoutId,
        payoutDate: batch.payoutDate,
        currency: batch.currency,
        gross: batch.grossSalesMinorUnits.toString(),
        refunds: batch.refundsMinorUnits.toString(),
        fees: batch.feesMinorUnits.toString(),
        net: batch.netMinorUnits.toString(),
        items: normalizedItems,
      }),
    )
    .digest("hex");
}

const requiredColumns = [
  "automatic_payout_id",
  "balance_transaction_id",
  "reporting_category",
  "currency",
  "gross",
  "fee",
  "net",
] as const;

const effectiveDateColumns = [
  "automatic_payout_effective_at",
  "automatic_payout_effective_at_utc",
] as const;

const createdDateColumns = ["created", "created_utc"] as const;

function parseCalendarDate(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/.exec(trimmed);
  if (!match?.[1]) return null;
  const iso = match[1];
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

export type StripeClassifiedActivity = {
  grossSalesMinorUnits: bigint;
  refundsMinorUnits: bigint;
  feesMinorUnits: bigint;
};

const CHARGE_CATEGORIES = new Set(["charge", "payment"]);
const REFUND_CATEGORIES = new Set(["refund", "payment_refund"]);
const STANDALONE_FEE_CATEGORIES = new Set(["fee", "stripe_fee", "tax_fee", "network_cost"]);

/**
 * Maps a single Stripe balance transaction (already verified as `gross - fee === net`) into
 * sales, refunds and processing fees. Returns null for unsupported categories (such as
 * reserves, adjustments, transfers or disputes) or unexpected signs so callers can require
 * explicit manual reconciliation rather than silently misclassifying movements.
 */
export function classifyStripeBalanceActivity(
  rawCategory: string,
  grossMinor: bigint,
  feeMinor: bigint,
  netMinor: bigint,
): StripeClassifiedActivity | null {
  const category = rawCategory.trim().toLowerCase();
  if (CHARGE_CATEGORIES.has(category)) {
    if (grossMinor < 0n) return null;
    return { grossSalesMinorUnits: grossMinor, refundsMinorUnits: 0n, feesMinorUnits: feeMinor };
  }
  if (REFUND_CATEGORIES.has(category)) {
    if (grossMinor > 0n) return null;
    return { grossSalesMinorUnits: 0n, refundsMinorUnits: -grossMinor, feesMinorUnits: feeMinor };
  }
  if (STANDALONE_FEE_CATEGORIES.has(category)) {
    if (grossMinor > 0n) return null;
    // Standalone Stripe fees may be represented as (gross=0, fee=200, net=-200) or (gross=-300, fee=0, net=-300).
    // In both cases -netMinor === feeMinor - grossMinor, preserving grossSales - refunds - fees === net.
    return { grossSalesMinorUnits: 0n, refundsMinorUnits: 0n, feesMinorUnits: -netMinor };
  }
  return null;
}

/**
 * Parses Stripe's official Itemized Payout Reconciliation CSV (`payout_reconciliation.itemized`).
 * Validates `gross - fee === net` on every row in exact integer minor units and groups by
 * `automatic_payout_id`.
 */
export function readStripePayoutReconciliation(input: string): ParsedStripePayoutBatch[] {
  let sawHeader = false;
  let effectiveDateColumn: string | undefined;
  let createdDateColumn: string | undefined;
  let records: Record<string, string>[];
  try {
    records = parse(input, {
      bom: true,
      skip_empty_lines: true,
      columns(headers: string[]) {
        sawHeader = true;
        const normalized = headers.map((h) => h.trim());
        for (const col of requiredColumns) {
          if (!normalized.includes(col)) {
            throw new Error(t("server.stripeColumnMissing", { name: col }));
          }
          if (normalized.indexOf(col) !== normalized.lastIndexOf(col)) {
            throw new Error(t("server.stripeColumnDuplicate", { name: col }));
          }
        }
        effectiveDateColumn = effectiveDateColumns.find((col) => normalized.includes(col));
        if (!effectiveDateColumn) {
          throw new Error(
            t("server.stripeColumnMissing", { name: "automatic_payout_effective_at" }),
          );
        }
        createdDateColumn = createdDateColumns.find((col) => normalized.includes(col));
        return normalized;
      },
    });
  } catch (error) {
    if (error instanceof CsvError) throw new Error(t("server.stripeCsvMalformed"));
    throw error;
  }

  if (!sawHeader || !records.length) {
    throw new Error(t("server.stripeCsvEmpty"));
  }

  type Accumulator = {
    payoutId: string;
    payoutDate: string;
    currency: Currency;
    grossSalesMinorUnits: bigint;
    refundsMinorUnits: bigint;
    feesMinorUnits: bigint;
    netMinorUnits: bigint;
    items: StripePayoutActivityItem[];
    seenTxnIds: Set<string>;
  };

  const batches = new Map<string, Accumulator>();

  records.forEach((row, idx) => {
    const rowNumber = idx + 2;
    const payoutId = (row.automatic_payout_id ?? "").trim();
    if (!payoutId) {
      throw new Error(t("server.stripeFieldInvalid", { rowNumber, field: "automatic_payout_id" }));
    }
    const category = (row.reporting_category ?? "").trim().toLowerCase();
    if (!category) {
      throw new Error(t("server.stripeFieldInvalid", { rowNumber, field: "reporting_category" }));
    }
    // Skip summary payout rows if included in the export
    if (category === "payout") return;

    const txnId = (row.balance_transaction_id ?? "").trim();
    if (!txnId) {
      throw new Error(
        t("server.stripeFieldInvalid", { rowNumber, field: "balance_transaction_id" }),
      );
    }

    const rawCurrency = (row.currency ?? "").trim().toUpperCase();
    if (!isVerifiedConnectorCurrency(rawCurrency)) {
      throw new Error(t("server.stripeFieldInvalid", { rowNumber, field: "currency" }));
    }
    const currency: Currency = rawCurrency;

    const payoutDate = parseCalendarDate(
      effectiveDateColumn ? (row[effectiveDateColumn] ?? "") : "",
    );
    if (!payoutDate) {
      throw new Error(
        t("server.stripeFieldInvalid", {
          rowNumber,
          field: effectiveDateColumn ?? "automatic_payout_effective_at",
        }),
      );
    }

    const createdDate =
      (createdDateColumn ? parseCalendarDate(row[createdDateColumn] ?? "") : null) ?? payoutDate;

    let gross: ReturnType<typeof parseMoney>;
    let fee: ReturnType<typeof parseMoney>;
    let net: ReturnType<typeof parseMoney>;
    try {
      gross = parseMoney((row.gross ?? "").trim(), currency);
    } catch {
      throw new Error(t("server.stripeFieldInvalid", { rowNumber, field: "gross" }));
    }
    try {
      fee = parseMoney((row.fee ?? "").trim(), currency);
    } catch {
      throw new Error(t("server.stripeFieldInvalid", { rowNumber, field: "fee" }));
    }
    try {
      net = parseMoney((row.net ?? "").trim(), currency);
    } catch {
      throw new Error(t("server.stripeFieldInvalid", { rowNumber, field: "net" }));
    }

    // Stripe official convention: fee is deducted from gross so gross - fee === net
    if (gross.minorUnits - fee.minorUnits !== net.minorUnits) {
      throw new Error(t("server.stripeRowBalanceMismatch", { rowNumber }));
    }

    let batch = batches.get(payoutId);
    if (!batch) {
      batch = {
        payoutId,
        payoutDate,
        currency,
        grossSalesMinorUnits: 0n,
        refundsMinorUnits: 0n,
        feesMinorUnits: 0n,
        netMinorUnits: 0n,
        items: [],
        seenTxnIds: new Set(),
      };
      batches.set(payoutId, batch);
    } else {
      if (batch.currency !== currency) {
        throw new Error(t("server.stripePayoutMixedCurrency", { payoutId }));
      }
      if (batch.payoutDate !== payoutDate) {
        throw new Error(t("server.stripePayoutDateMismatch", { payoutId }));
      }
    }

    if (batch.seenTxnIds.has(txnId)) {
      throw new Error(t("server.stripeDuplicateTransaction", { rowNumber, txnId }));
    }
    const classified = classifyStripeBalanceActivity(
      category,
      gross.minorUnits,
      fee.minorUnits,
      net.minorUnits,
    );
    if (!classified) {
      throw new Error(t("server.stripeFieldInvalid", { rowNumber, field: "reporting_category" }));
    }
    batch.seenTxnIds.add(txnId);

    batch.grossSalesMinorUnits += classified.grossSalesMinorUnits;
    batch.refundsMinorUnits += classified.refundsMinorUnits;
    batch.feesMinorUnits += classified.feesMinorUnits;
    batch.netMinorUnits += net.minorUnits;

    batch.items.push({
      balanceTransactionId: txnId,
      reportingCategory: category,
      createdDate,
      description: (row.description ?? "").trim(),
      gross: serializeMoney(gross),
      fee: serializeMoney(fee),
      net: serializeMoney(net),
    });
  });

  if (!batches.size) {
    throw new Error(t("server.stripeCsvEmpty"));
  }

  const parsed: ParsedStripePayoutBatch[] = [];
  for (const batch of batches.values()) {
    if (batch.netMinorUnits <= 0n || batch.feesMinorUnits < 0n) {
      throw new Error(t("server.stripePayoutNonPositive", { payoutId: batch.payoutId }));
    }
    if (
      batch.grossSalesMinorUnits - batch.refundsMinorUnits - batch.feesMinorUnits !==
      batch.netMinorUnits
    ) {
      throw new Error(t("server.stripePayoutReconcileFailed", { payoutId: batch.payoutId }));
    }
    parsed.push({
      payoutId: batch.payoutId,
      payoutDate: batch.payoutDate,
      currency: batch.currency,
      grossSalesMinorUnits: batch.grossSalesMinorUnits,
      refundsMinorUnits: batch.refundsMinorUnits,
      feesMinorUnits: batch.feesMinorUnits,
      netMinorUnits: batch.netMinorUnits,
      transactionCount: batch.items.length,
      items: [...batch.items].sort((a, b) =>
        a.balanceTransactionId.localeCompare(b.balanceTransactionId),
      ),
    });
  }

  return parsed.sort(
    (a, b) => b.payoutDate.localeCompare(a.payoutDate) || a.payoutId.localeCompare(b.payoutId),
  );
}
