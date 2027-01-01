import { randomUUID } from "node:crypto";
import { unzipSync, strFromU8 } from "fflate";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { categoryStore } from "../categories/store";
import { companyStore } from "../company-store";
import { directorLoanStore } from "../director-loans/store";
import { expenseStore } from "../expenses/store";
import { accountantPackStore } from "../export/accountant-pack";
import { statementStore } from "../imports/statement-store";
import { invoiceStore } from "../invoice-store";
import { paymentStore } from "../payments/store";
import { reportingStore } from "../reporting/store";
import { bankTreatmentStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const soleTraderProfile = { countryCode: "GB", businessType: "uk-sole-trader" } as const;
const ltdProfile = { countryCode: "GB", businessType: "uk-ltd" } as const;

const HEADER =
  "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate";

function csvRow(
  date: string,
  id: string,
  type: string,
  description: string,
  amount: string,
  balance: string,
) {
  return `${date},${id},${type},COMPLETED,${description},,Main GBP,GBP,${amount},${amount},GBP,${amount},0.00,GBP,${balance},`;
}

describe.skipIf(!databaseUrl)("UK Sole Trader mode end-to-end", () => {
  const schema = `sole_trader_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const companies = companyStore(database);
  const categories = categoryStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const treatments = bankTreatmentStore(database);
  const loans = directorLoanStore(database);
  const invoices = invoiceStore(database);
  const payments = paymentStore(database);
  const reporting = reportingStore(database);
  const sheets = balanceSheetStore(database);
  const packs = accountantPackStore(database);

  const userId = randomUUID();
  let soleCompanyId: string;
  let ltdCompanyId: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [userId, "Alex Freelancer", "sole-trader@example.test"],
    );
    soleCompanyId = (await companies.createCompany(userId, "Alex Design Studio", soleTraderProfile))
      .id;
    ltdCompanyId = (await companies.createCompany(userId, "Alex Holdings Ltd", ltdProfile)).id;
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("seeds SA103 categories without director payroll, reconciles capital & drawings across P&L, Balance Sheet and Accountant Pack, and guards profile switches", async () => {
    // 1) SA103 categories seeded for sole trader; no Director salary & payroll
    const soleCats = await categories.loadCategories(userId, soleCompanyId);
    expect(soleCats.items.some((item) => item.id === "payroll")).toBe(false);
    expect(soleCats.items.find((item) => item.id === "materials")?.name).toBe(
      "Cost of goods bought for resale",
    );
    expect(soleCats.items.find((item) => item.id === "travel")?.name).toBe("Car, van & travel");

    // 2) Import statement:
    //    - 2026-04-01: +1000.00 TOPUP (Owner's capital introduced) -> 1000.00
    //    - 2026-04-05: +500.00  TRANSFER (Client invoice payment)   -> 1500.00
    //    - 2026-04-08: -100.00  CARD_PAYMENT (SA103 expense)        -> 1400.00
    //    - 2026-04-12: -300.00  TRANSFER (Owner's drawings)         -> 1100.00
    const csv = [
      HEADER,
      csvRow("2026-04-12", "st-draw", "TRANSFER", "Personal drawings", "-300.00", "1100.00"),
      csvRow("2026-04-08", "st-exp", "CARD_PAYMENT", "Hetzner Cloud", "-100.00", "1400.00"),
      csvRow("2026-04-05", "st-inv", "TOPUP", "Acme Client Ltd", "500.00", "1500.00"),
      csvRow("2026-04-01", "st-cap", "TOPUP", "Personal savings transfer", "1000.00", "1000.00"),
    ].join("\n");
    const preview = await statements.preview(userId, soleCompanyId, csv);
    await statements.confirm(userId, soleCompanyId, csv, preview.fileHash);

    const rows = await statements.listTransactions(userId, soleCompanyId);
    const bySource = (sourceId: string) => {
      const row = rows.find((r) => r.transactionId === sourceId);
      if (!row) throw new Error(`Missing ${sourceId}`);
      return row;
    };

    // Sole trader rejects dividend & director loan
    await expect(
      treatments.recordTreatment(userId, soleCompanyId, {
        approvalId: randomUUID(),
        transactionId: bySource("st-draw").id,
        evidenceHash: bySource("st-draw").evidenceHash,
        kind: "dividend",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      loans.recordDirectorLoan(userId, soleCompanyId, {
        transactionId: bySource("st-cap").id,
        evidenceHash: bySource("st-cap").evidenceHash,
        approvalId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Record owner's capital introduced
    await treatments.recordTreatment(userId, soleCompanyId, {
      approvalId: randomUUID(),
      transactionId: bySource("st-cap").id,
      evidenceHash: bySource("st-cap").evidenceHash,
      kind: "owner-capital",
      note: "Initial business float",
    });

    // Issue invoice & match payment
    const invoiceTerms = {
      customer: "Acme Client Ltd",
      description: "Design sprint",
      amount: "500.00",
      currency: "GBP" as const,
      issueDate: "2026-04-02",
      dueDate: "2026-04-16",
      seller: {
        name: "Alex Design Studio",
        email: "alex@example.test",
        addressLine1: "10 Studio Lane",
        addressLine2: "",
        city: "London",
        postalCode: "E1 1AA",
        country: "United Kingdom",
      },
      buyer: {
        id: "buyer-acme",
        name: "Acme Client Ltd",
        email: "ap@acme.test",
        addressLine1: "20 Client Street",
        addressLine2: "",
        city: "London",
        postalCode: "EC1A 1BB",
        country: "United Kingdom",
      },
    };
    const draft = await invoices.createDraft(userId, soleCompanyId, invoiceTerms);
    const issued = await invoices.issue(
      userId,
      soleCompanyId,
      draft.id,
      draft.version,
      draft.invoice,
    );
    await payments.matchPayment(userId, soleCompanyId, {
      approvalId: randomUUID(),
      transactionId: bySource("st-inv").id,
      evidenceHash: bySource("st-inv").evidenceHash,
      invoiceId: issued.id,
      invoiceVersion: issued.version,
    });

    // Approve SA103 expense
    await expenses.recordExpenses(userId, soleCompanyId, {
      approvalId: randomUUID(),
      category: "subscriptions",
      categoryName: "Software & subscriptions",
      transactions: [
        { transactionId: bySource("st-exp").id, evidenceHash: bySource("st-exp").evidenceHash },
      ],
    });

    // Record owner's drawings
    const drawings = await treatments.recordTreatment(userId, soleCompanyId, {
      approvalId: randomUUID(),
      transactionId: bySource("st-draw").id,
      evidenceHash: bySource("st-draw").evidenceHash,
      kind: "owner-drawings",
      note: "Monthly personal withdrawal",
    });

    // 3) P&L excludes both owner-capital and owner-drawings: Income 500, Expenses 100, Profit 400
    const pnl = await reporting.loadProfitAndLoss(userId, soleCompanyId, {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    expect(pnl.performance).toEqual([
      {
        currency: "GBP",
        income: { currency: "GBP", minorUnits: "50000" },
        expenses: { currency: "GBP", minorUnits: "10000" },
        profit: { currency: "GBP", minorUnits: "40000" },
      },
    ]);

    // 4) Balance Sheet balances exactly:
    //    Assets: Cash 1100.00, Receivables 0.00 = 1100.00
    //    Equity: Owner's capital +1000.00, Owner's drawings -300.00, Earnings +400.00 = 1100.00
    const sheet = await sheets.loadBalanceSheet(userId, soleCompanyId, "2026-04-30");
    expect(sheet.issues).toEqual([]);
    const byAccount = Object.fromEntries(sheet.lines.map((l) => [l.account, l.amount.minorUnits]));
    expect(byAccount).toEqual({
      cash: "110000",
      receivables: "0",
      "owner-capital": "100000",
      "owner-drawings": "-30000",
      earnings: "40000",
    });

    // 5) Accountant Pack omits director-loans.csv for sole traders and includes owner equity lines
    const pack = await packs.exportAccountantPack(userId, soleCompanyId, {
      from: "2026-04-01",
      to: "2026-04-30",
    });
    const entries = unzipSync(pack.bytes);
    expect(entries["director-loans.csv"]).toBeUndefined();
    const bsEntry = entries["balance-sheet.csv"];
    const txEntry = entries["transactions.csv"];
    if (!bsEntry || !txEntry) throw new Error("Expected balance-sheet.csv and transactions.csv");
    const bsCsv = strFromU8(bsEntry);
    expect(bsCsv).toContain("Owner’s capital introduced");
    expect(bsCsv).toContain("Owner’s drawings");
    const txCsv = strFromU8(txEntry);
    expect(txCsv).toContain("Owner’s capital introduced");
    expect(txCsv).toContain("Owner’s drawings");

    // 6) Profile switch guard prevents switching sole trader with active owner equity to limited-company
    await expect(
      categories.saveCompanySettings(userId, soleCompanyId, { businessProfile: ltdProfile }),
    ).rejects.toMatchObject({ code: "conflict" });

    // 7) Reversing owner-drawings works cleanly and leaves immutable reversal history
    await treatments.reverseTreatment(userId, soleCompanyId, {
      transactionId: bySource("st-draw").id,
      treatmentId: drawings.id,
      evidenceHash: bySource("st-draw").evidenceHash,
      reason: "Entered in error",
    });
    const afterReversal = (await statements.listTransactions(userId, soleCompanyId)).find(
      (r) => r.transactionId === "st-draw",
    );
    expect(afterReversal?.treatment).toBeNull();
    expect(afterReversal?.reversalHistory).toHaveLength(1);
    expect(afterReversal?.reversalHistory?.[0]?.kind).toBe("owner-drawings");

    // 8) UK Ltd company rejects owner-drawings and owner-capital
    const ltdCsv = [
      HEADER,
      csvRow("2026-04-02", "ltd-out", "TRANSFER", "Director transfer", "-200.00", "800.00"),
      csvRow("2026-04-01", "ltd-in", "TOPUP", "Founder deposit", "1000.00", "1000.00"),
    ].join("\n");
    const ltdPreview = await statements.preview(userId, ltdCompanyId, ltdCsv);
    await statements.confirm(userId, ltdCompanyId, ltdCsv, ltdPreview.fileHash);
    const ltdRows = await statements.listTransactions(userId, ltdCompanyId);
    const ltdIn = ltdRows.find((r) => r.transactionId === "ltd-in");
    const ltdOut = ltdRows.find((r) => r.transactionId === "ltd-out");
    if (!ltdIn || !ltdOut) throw new Error("Expected ltd-in and ltd-out");

    await expect(
      treatments.recordTreatment(userId, ltdCompanyId, {
        approvalId: randomUUID(),
        transactionId: ltdIn.id,
        evidenceHash: ltdIn.evidenceHash,
        kind: "owner-capital",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      treatments.recordTreatment(userId, ltdCompanyId, {
        approvalId: randomUUID(),
        transactionId: ltdOut.id,
        evidenceHash: ltdOut.evidenceHash,
        kind: "owner-drawings",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Switching Ltd with active dividend to sole-trader is also blocked
    await treatments.recordTreatment(userId, ltdCompanyId, {
      approvalId: randomUUID(),
      transactionId: ltdOut.id,
      evidenceHash: ltdOut.evidenceHash,
      kind: "dividend",
    });
    await expect(
      categories.saveCompanySettings(userId, ltdCompanyId, { businessProfile: soleTraderProfile }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});
