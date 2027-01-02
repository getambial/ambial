import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { balanceSheetStore } from "../balance-sheet/store";
import { companyStore } from "../company-store";
import { directorLoanStore } from "../director-loans/store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { reportingStore } from "../reporting/store";
import { openingBalanceStore } from "./store";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const headers = [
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

function csv(rows: string[][]) {
  return [headers, ...rows]
    .map((row) => row.map((v) => `"${v.replaceAll('"', '""')}"`).join(","))
    .join("\r\n");
}

describe.skipIf(!databaseUrl)(
  "Opening balances across Balance Sheet, Director Loans and P&L",
  () => {
    const schema = `opening_test_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    const database = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
    });
    const companies = companyStore(database);
    const statements = statementStore(database);
    const expenses = expenseStore(database);
    const loans = directorLoanStore(database);
    const openings = openingBalanceStore(database);
    const balanceSheets = balanceSheetStore(database, async () => []);
    const reporting = reportingStore(database, async () => []);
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
        await companies.createCompany(userId, "Migrating Ltd", {
          countryCode: "GB",
          businessType: "uk-ltd",
        })
      ).id;
    });

    afterAll(async () => {
      await database.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });

    it("reconciles migrating companies with nonzero opening cash and director loan balances", async () => {
      // Company migrates on 2026-04-01 with £4,500.00 cash and £1,200.00 owed to founder.
      // First statement has:
      // - 2026-04-05: -£50.00 hosting expense -> balance £4,450.00
      // - 2026-04-10: -£500.00 director loan repayment -> balance £3,950.00
      const statement = csv([
        [
          "2026-04-10",
          "tx-repay",
          "TRANSFER",
          "COMPLETED",
          "Repay founder",
          "",
          "Main GBP",
          "GBP",
          "-500.00",
          "-500.00",
          "GBP",
          "-500.00",
          "0.00",
          "GBP",
          "3950.00",
          "",
        ],
        [
          "2026-04-05",
          "tx-exp",
          "CARD_PAYMENT",
          "COMPLETED",
          "Hosting",
          "",
          "Main GBP",
          "GBP",
          "-50.00",
          "-50.00",
          "GBP",
          "-50.00",
          "0.00",
          "GBP",
          "4450.00",
          "",
        ],
      ]);
      const preview = await statements.preview(userId, companyId, statement);
      await statements.confirm(userId, companyId, statement, preview.fileHash);

      const rows = await statements.listTransactions(userId, companyId);
      const expRow = rows.find((r) => r.transactionId === "tx-exp");
      const repayRow = rows.find((r) => r.transactionId === "tx-repay");
      if (!expRow || !repayRow) throw new Error("Missing imported statement rows.");

      await expenses.recordExpense(userId, companyId, {
        approvalId: randomUUID(),
        transactionId: expRow.id,
        evidenceHash: expRow.evidenceHash,
        category: "subscriptions",
        categoryName: "Subscriptions",
      });

      // Without opening balances, implied opening £4,500.00 is detected and Balance Sheet flags opening-balance
      const detected = await openings.loadOpeningBalances(userId, companyId);
      expect(detected.wallets).toEqual([
        {
          walletId: expect.any(String),
          provider: "revolut",
          account: "Main GBP",
          currency: "GBP",
          earliestDate: "2026-04-05",
          impliedOpening: { currency: "GBP", minorUnits: "450000" },
          sources: [{ provider: "revolut", account: "Main GBP" }],
        },
      ]);
      const beforeSheet = await balanceSheets.loadBalanceSheet(userId, companyId, "2026-04-30");
      expect(beforeSheet.issues).toContain("opening-balance");

      // Cross-company isolation
      await expect(
        openings.saveOpeningBalance(outsiderId, companyId, {
          accountKind: "wallet",
          provider: "revolut",
          account: "Main GBP",
          currency: "GBP",
          amount: "4500.00",
          asOfDate: "2026-03-31",
          operationId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "not-found" });

      // Record wallet opening balance (£4,500.00) and director loan opening balance (£1,200.00)
      const savedWallet = await openings.saveOpeningBalance(userId, companyId, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: "4500.00",
        asOfDate: "2026-03-31",
        operationId: randomUUID(),
      });
      const savedLoan = await openings.saveOpeningBalance(userId, companyId, {
        accountKind: "director-loan",
        currency: "GBP",
        amount: "1200.00",
        asOfDate: "2026-03-31",
        operationId: randomUUID(),
      });

      // Now the founder CAN repay £500 against the £1,200 opening director loan!
      const repayPreview = await loans.previewDirectorLoanRepayment(userId, companyId, {
        transactionId: repayRow.id,
        evidenceHash: repayRow.evidenceHash,
      });
      expect(repayPreview.eligible).toBe(true);
      expect(repayPreview.before).toEqual({ currency: "GBP", minorUnits: "120000" });
      expect(repayPreview.after).toEqual({ currency: "GBP", minorUnits: "70000" });

      await loans.recordDirectorLoanRepayment(userId, companyId, {
        transactionId: repayRow.id,
        evidenceHash: repayRow.evidenceHash,
        expectedBefore: repayPreview.before,
        partyId: repayPreview.partyId,
        previewToken: repayPreview.previewToken,
      });

      // Balance Sheet as at 2026-04-30 is now 100% complete and balanced!
      // Cash: £4,500 - £50 - £500 = £3,950.00
      // Director payable: £1,200 - £500 = £700.00
      // Retained earnings: (£4,500 - £1,200 opening equity = £3,300) - £50 expense = £3,250.00
      // Check: Assets (£3,950) === Liabilities (£700) + Equity (£3,250)!
      const sheet = await balanceSheets.loadBalanceSheet(userId, companyId, "2026-04-30");
      expect(sheet.issues).toEqual([]);
      expect(sheet.lines.find((l) => l.account === "cash")?.amount.minorUnits).toBe("395000");
      expect(sheet.lines.find((l) => l.account === "director-payable")?.amount.minorUnits).toBe(
        "70000",
      );
      expect(sheet.lines.find((l) => l.account === "earnings")?.amount.minorUnits).toBe("325000");

      // Profit & Loss for April is completely unaffected by opening balances (only the £50 expense!)
      const pnl = await reporting.loadProfitAndLoss(userId, companyId, {
        from: "2026-04-01",
        to: "2026-04-30",
      });
      expect(pnl.performance).toEqual([
        {
          currency: "GBP",
          income: { currency: "GBP", minorUnits: "0" },
          expenses: { currency: "GBP", minorUnits: "5000" },
          profit: { currency: "GBP", minorUnits: "-5000" },
        },
      ]);

      // Wrong opening balance still flags opening-balance instead of inventing a plug
      const updatedWallet = await openings.saveOpeningBalance(userId, companyId, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: "4000.00",
        asOfDate: "2026-03-31",
        expectedId: savedWallet.id,
        expectedRevision: savedWallet.revision,
        operationId: randomUUID(),
      });
      const mismatched = await balanceSheets.loadBalanceSheet(userId, companyId, "2026-04-30");
      expect(mismatched.issues).toContain("opening-balance");

      // Cleanup deletion works when no repayments depend on the opening balance
      await openings.deleteOpeningBalance(
        userId,
        companyId,
        savedWallet.id,
        updatedWallet.revision,
      );
      // Director loan opening balance (£1,200) CANNOT be deleted or lowered below £500 because a £500 repayment depends on it!
      await expect(
        openings.deleteOpeningBalance(userId, companyId, savedLoan.id, savedLoan.revision),
      ).rejects.toThrow();
      await expect(
        openings.saveOpeningBalance(userId, companyId, {
          accountKind: "director-loan",
          currency: "GBP",
          amount: "400.00",
          asOfDate: "2026-03-31",
          expectedId: savedLoan.id,
          expectedRevision: savedLoan.revision,
          operationId: randomUUID(),
        }),
      ).rejects.toThrow();
      // Updating it to £600 (still >= £500 repayment) succeeds cleanly!
      const updatedLoan = await openings.saveOpeningBalance(userId, companyId, {
        accountKind: "director-loan",
        currency: "GBP",
        amount: "600.00",
        asOfDate: "2026-03-31",
        expectedId: savedLoan.id,
        expectedRevision: savedLoan.revision,
        operationId: randomUUID(),
      });
      expect(updatedLoan.amount.minorUnits).toBe("60000");
    });

    it("handles negative overdraft/director-receivable balances, concurrent upserts, profile gating and outsider isolation", async () => {
      const companies = companyStore(database);
      const openings = openingBalanceStore(database);
      const balanceSheets = balanceSheetStore(database, async () => []);

      // Unconfirmed profile company cannot save director-loan opening balance
      const unconfirmed = await companies.createCompany(userId, "Unconfirmed Co");
      await expect(
        openings.saveOpeningBalance(userId, unconfirmed.id, {
          accountKind: "director-loan",
          currency: "GBP",
          amount: "500.00",
          asOfDate: "2026-03-31",
          operationId: randomUUID(),
        }),
      ).rejects.toThrow();

      // Concurrent identical first-time saves with the same operationId serialize cleanly without false conflict
      const ukCo = await companies.createCompany(userId, "Overdraft Ltd", {
        countryCode: "GB",
        businessType: "uk-ltd",
      });
      const concurrentWalletOp = randomUUID();
      const [first, second] = await Promise.all([
        openings.saveOpeningBalance(userId, ukCo.id, {
          accountKind: "wallet",
          provider: "revolut",
          account: "Main GBP",
          currency: "GBP",
          amount: "-250.00",
          asOfDate: "2026-03-31",
          operationId: concurrentWalletOp,
        }),
        openings.saveOpeningBalance(userId, ukCo.id, {
          accountKind: "wallet",
          provider: "revolut",
          account: "Main GBP",
          currency: "GBP",
          amount: "-250.00",
          asOfDate: "2026-03-31",
          operationId: concurrentWalletOp,
        }),
      ]);
      expect(first.amount.minorUnits).toBe("-25000");
      expect(second.amount.minorUnits).toBe("-25000");
      expect(second.id).toBe(first.id);

      // Negative director loan opening balance = director owes company (director-receivable)
      const dl = await openings.saveOpeningBalance(userId, ukCo.id, {
        accountKind: "director-loan",
        currency: "GBP",
        amount: "-400.00",
        asOfDate: "2026-03-31",
        operationId: randomUUID(),
      });
      const sheet = await balanceSheets.loadBalanceSheet(userId, ukCo.id, "2026-04-30");
      expect(sheet.issues).toEqual([]);
      expect(sheet.lines.find((l) => l.account === "overdraft")?.amount.minorUnits).toBe("25000");
      expect(sheet.lines.find((l) => l.account === "director-receivable")?.amount.minorUnits).toBe(
        "40000",
      );
      expect(sheet.lines.find((l) => l.account === "earnings")?.amount.minorUnits).toBe("15000");

      // Outsider cannot read or delete opening balances
      await expect(openings.loadOpeningBalances(outsiderId, ukCo.id)).rejects.toThrow();
      await expect(
        openings.deleteOpeningBalance(outsiderId, ukCo.id, dl.id, dl.revision),
      ).rejects.toThrow();
    });
  },
);
