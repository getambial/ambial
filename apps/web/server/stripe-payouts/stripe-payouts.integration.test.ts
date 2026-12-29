import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { reportingStore } from "../reporting/store";
import { stripePayoutStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const revolutHeaders = [
  "Date completed (UTC)",
  "ID",
  "Type",
  "State",
  "Description",
  "Reference",
  "Account",
  "Payment currency",
  "Total amount",
  "Amount",
  "Orig currency",
  "Orig amount",
  "Fee",
  "Fee currency",
  "Balance",
  "Exchange rate",
];

const stripeHeaders = [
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

function toCsv(headers: string[], rows: string[][]) {
  return [headers, ...rows]
    .map((r) => r.map((v) => `"${v.replaceAll('"', '""')}"`).join(","))
    .join("\r\n");
}

describe.skipIf(!databaseUrl)("Stripe payout import, matching, reporting and reversal", () => {
  const schema = `stripe_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const stripe = stripePayoutStore(database);
  const reporting = reportingStore(database, async () => []);
  const balanceSheets = balanceSheetStore(database, async () => []);
  const userId = randomUUID();
  const outsiderId = randomUUID();
  let companyId: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1,$2,$3,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),($4,$5,$6,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)',
      [userId, "Founder", "founder@example.test", outsiderId, "Outsider", "out@example.test"],
    );
    companyId = (
      await companies.createCompany(userId, "Stripe Studio Ltd", {
        countryCode: "GB",
        businessType: "limited-company",
      })
    ).id;
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("imports Stripe payout batches idempotently, splits P&L sales and fees, balances Balance Sheet and supports reversal", async () => {
    const bankCsv = toCsv(revolutHeaders, [
      [
        "2026-11-12",
        "rev-payout-1",
        "TOPUP",
        "COMPLETED",
        "STRIPE PAYMENTS UK",
        "po_1001",
        "Main GBP",
        "GBP",
        "96.80",
        "96.80",
        "GBP",
        "96.80",
        "0.00",
        "GBP",
        "96.80",
        "",
      ],
    ]);
    const bankPreview = await statements.preview(userId, companyId, bankCsv);
    await statements.confirm(userId, companyId, bankCsv, bankPreview.fileHash);

    const stripeCsv = toCsv(stripeHeaders, [
      [
        "po_1001",
        "2026-11-12 00:00:00",
        "txn_1",
        "2026-11-10 10:00:00",
        "charge",
        "gbp",
        "120.00",
        "4.20",
        "115.80",
        "Subscriptions",
      ],
      [
        "po_1001",
        "2026-11-12 00:00:00",
        "txn_2",
        "2026-11-11 09:00:00",
        "refund",
        "gbp",
        "-19.00",
        "0.00",
        "-19.00",
        "Partial refund",
      ],
    ]);

    // Cross-company isolation
    await expect(stripe.previewPayouts(outsiderId, companyId, stripeCsv)).rejects.toMatchObject({
      code: "not-found",
    });

    const preview = await stripe.previewPayouts(userId, companyId, stripeCsv);
    expect(preview.newCount).toBe(1);
    const imported = await stripe.confirmPayouts(userId, companyId, stripeCsv, preview.fileHash);
    expect(imported).toEqual({ importedCount: 1, duplicateCount: 0 });

    // Re-import is idempotent
    const reimport = await stripe.confirmPayouts(userId, companyId, stripeCsv, preview.fileHash);
    expect(reimport).toEqual({ importedCount: 0, duplicateCount: 1 });

    const txRows = await statements.listTransactions(userId, companyId);
    const deposit = txRows[0];
    if (!deposit) throw new Error("Missing bank deposit");

    const candidates = await stripe.listPayoutCandidates(userId, companyId, deposit.id);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      payoutId: "po_1001",
      grossSales: { currency: "GBP", minorUnits: "12000" },
      refunds: { currency: "GBP", minorUnits: "1900" },
      fees: { currency: "GBP", minorUnits: "420" },
      net: { currency: "GBP", minorUnits: "9680" },
      referenceMatch: true,
    });

    const batchId = candidates[0]?.batchId;
    if (!batchId) throw new Error("Missing batchId");
    const approvalId = randomUUID();
    await stripe.matchPayout(userId, companyId, {
      approvalId,
      transactionId: deposit.id,
      evidenceHash: deposit.evidenceHash,
      batchId,
    });
    // Idempotent retry
    await stripe.matchPayout(userId, companyId, {
      approvalId,
      transactionId: deposit.id,
      evidenceHash: deposit.evidenceHash,
      batchId,
    });

    expect(await expenses.countPendingReview(userId, companyId)).toBe(0);

    // P&L: Net sales = £120.00 - £19.00 = £101.00, Stripe fees = £4.20 (bank-fees), Profit = £96.80!
    const pnl = await reporting.loadProfitAndLoss(userId, companyId, {
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(pnl.performance).toEqual([
      {
        currency: "GBP",
        income: { currency: "GBP", minorUnits: "10100" },
        expenses: { currency: "GBP", minorUnits: "420" },
        profit: { currency: "GBP", minorUnits: "9680" },
      },
    ]);
    expect(pnl.spending).toEqual([
      {
        categoryId: "bank-fees",
        categoryName: "Bank & payment fees",
        amount: { currency: "GBP", minorUnits: "420" },
      },
    ]);

    // Balance Sheet: Cash £96.80 === Retained earnings £96.80, zero issues!
    const sheet = await balanceSheets.loadBalanceSheet(userId, companyId, "2026-11-30");
    expect(sheet.issues).toEqual([]);
    expect(sheet.lines.find((l) => l.account === "cash")?.amount.minorUnits).toBe("9680");
    expect(sheet.lines.find((l) => l.account === "earnings")?.amount.minorUnits).toBe("9680");

    // Reverse the match and confirm both deposit and batch return to unmatched with audit trail
    const matchedRows = await statements.listTransactions(userId, companyId);
    const matchId = matchedRows[0]?.matchedStripePayout?.matchId;
    if (!matchId) throw new Error("Missing matchId");
    await stripe.reversePayoutMatch(userId, companyId, {
      transactionId: deposit.id,
      matchId,
      evidenceHash: deposit.evidenceHash,
      reason: "Matched wrong payout batch",
    });

    expect(await expenses.countPendingReview(userId, companyId)).toBe(1);
    const afterReverse = await statements.listTransactions(userId, companyId);
    expect(afterReverse[0]?.matchedStripePayout).toBeUndefined();
    expect(afterReverse[0]?.reversalHistory?.[0]).toMatchObject({
      kind: "stripe-payout",
      reason: "Matched wrong payout batch",
    });
    expect(await stripe.listPayoutCandidates(userId, companyId, deposit.id)).toHaveLength(1);

    // After reversal, P&L no longer includes the Stripe sales or fees and listPayoutBatches shows unmatched
    const pnlAfterReverse = await reporting.loadProfitAndLoss(userId, companyId, {
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(pnlAfterReverse.performance[0]?.income.minorUnits).toBe("0");
    expect(pnlAfterReverse.performance[0]?.expenses.minorUnits).toBe("0");
    const batches = await stripe.listPayoutBatches(userId, companyId);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.matchedTransactionId).toBeNull();

    // Tampered fileHash, altered payout_id re-import, outsider isolation, and double-reversal are all rejected
    await expect(
      stripe.confirmPayouts(userId, companyId, stripeCsv, "tampered-hash"),
    ).rejects.toThrow();
    await expect(stripe.listPayoutBatches(outsiderId, companyId)).rejects.toThrow();
    await expect(
      stripe.reversePayoutMatch(userId, companyId, {
        transactionId: deposit.id,
        matchId,
        evidenceHash: deposit.evidenceHash,
        reason: "Double reversal",
      }),
    ).rejects.toThrow();

    const alteredStripeCsv = toCsv(stripeHeaders, [
      [
        "po_1001",
        "2026-11-12 00:00:00",
        "txn_1",
        "2026-11-10 10:00:00",
        "charge",
        "gbp",
        "999.00",
        "2.50",
        "996.50",
        "Altered amount",
      ],
    ]);
    await expect(stripe.previewPayouts(userId, companyId, alteredStripeCsv)).rejects.toThrow();
  });
});
