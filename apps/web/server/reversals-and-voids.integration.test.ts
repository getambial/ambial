import { randomUUID } from "node:crypto";
import { serializeMoney } from "@ambial/core/money";
import { unzipSync, strFromU8 } from "fflate";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../scripts/migrate.mjs";
import { balanceSheetStore } from "./balance-sheet/store";
import { companyStore } from "./company-store";
import { directorLoanStore } from "./director-loans/store";
import { accountantPackStore } from "./export/accountant-pack";
import { statementStore } from "./imports/statement-store";
import { invoiceStore } from "./invoice-store";
import { paymentStore } from "./payments/store";
import { reportingStore } from "./reporting/store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const seller = {
  name: "Studio Ltd",
  email: "billing@studio.test",
  addressLine1: "1 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
  paymentTermsDays: 14,
};

const buyer = {
  id: "cust-1",
  name: "Acme Client Ltd",
  email: "ap@acme.test",
  addressLine1: "2 Client Road",
  addressLine2: "",
  city: "Manchester",
  postalCode: "M1 1AA",
  country: "United Kingdom",
};

function revolutCsv(rows: string[]) {
  return [
    "Date completed (UTC),ID,Type,State,Description,Reference,Account,Payment currency,Total amount,Amount,Orig currency,Orig amount,Fee,Fee currency,Balance,Exchange rate",
    ...rows,
  ].join("\n");
}

describe.skipIf(!databaseUrl)(
  "Invoice match reversals, director loan reversals, and invoice voids",
  () => {
    const schema = `rev_void_test_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    const database = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
    });
    const companies = companyStore(database);
    const invoices = invoiceStore(database);
    const statements = statementStore(database);
    const payments = paymentStore(database);
    const loans = directorLoanStore(database);
    const reports = reportingStore(database);
    const balanceSheets = balanceSheetStore(database);
    const exportsStore = accountantPackStore(database);
    const userId = randomUUID();
    let companyId: string;

    beforeAll(async () => {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await migrate(database);
      await database.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [userId, "Founder", "founder@revvoid.test"],
      );
      const created = await companies.createCompany(userId, "Studio Ltd", {
        countryCode: "GB",
        businessType: "uk-ltd",
      });
      companyId = created.id;
    });

    afterAll(async () => {
      await database.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });

    async function importCsv(rows: string[]) {
      const csv = revolutCsv(rows);
      const preview = await statements.preview(userId, companyId, csv);
      await statements.confirm(userId, companyId, csv, preview.fileHash);
      return statements.listTransactions(userId, companyId);
    }

    async function createAndIssueInvoice(description: string, amount: string, issueDate: string) {
      const draft = await invoices.createDraft(userId, companyId, {
        customer: buyer.name,
        buyer,
        seller,
        description,
        amount,
        currency: "GBP",
        issueDate,
        dueDate: issueDate,
        sections: [
          {
            id: "s1",
            title: "Services",
            lines: [{ id: "l1", description, quantity: "1", rate: amount, unit: "" }],
          },
        ],
      });
      return invoices.issue(userId, companyId, draft.id, draft.version, draft.invoice);
    }

    it("reverses an invoice payment match, preserves immutable audit history, and allows re-matching", async () => {
      const inv1 = await createAndIssueInvoice("First sprint", "500.00", "2026-06-01");
      const inv2 = await createAndIssueInvoice("Second sprint", "500.00", "2026-06-02");

      const txs = await importCsv([
        "2026-06-05,tx-inv-1,TOPUP,COMPLETED,Acme Client,INV-002,Main GBP,GBP,500.00,500.00,GBP,500.00,0.00,GBP,500.00,",
      ]);
      const deposit = txs.find((row) => row.transactionId === "tx-inv-1");
      if (!deposit) throw new Error("Missing deposit");

      // Match accidentally to inv1.
      await payments.matchPayment(userId, companyId, {
        approvalId: randomUUID(),
        transactionId: deposit.id,
        evidenceHash: deposit.evidenceHash,
        invoiceId: inv1.id,
        invoiceVersion: inv1.version,
      });
      expect(
        (await invoices.loadInvoice(userId, companyId, inv1.id))?.invoice.payment?.lineId,
      ).toBe(deposit.id);

      // Paid invoice cannot be voided while matched.
      await expect(
        invoices.voidInvoice(userId, companyId, inv1.id, inv1.version, "Wrong invoice"),
      ).rejects.toMatchObject({ code: "conflict" });

      const matchedDeposit = (await statements.listTransactions(userId, companyId)).find(
        (row) => row.id === deposit.id,
      );
      const matchId = matchedDeposit?.matchedInvoice?.matchId;
      if (!matchId) throw new Error("Expected active invoice matchId");

      // Reverse the match.
      await payments.reversePaymentMatch(userId, companyId, {
        transactionId: deposit.id,
        evidenceHash: deposit.evidenceHash,
        matchId,
        reason: "Matched to wrong invoice",
      });

      // Invoice is unpaid again; transaction is back in review with reversal history.
      expect(
        (await invoices.loadInvoice(userId, companyId, inv1.id))?.invoice.payment,
      ).toBeUndefined();
      const afterReverse = (await statements.listTransactions(userId, companyId)).find(
        (row) => row.id === deposit.id,
      );
      expect(afterReverse?.matchedInvoice).toBeNull();
      expect(afterReverse?.paymentEligible).toBe(true);
      expect(afterReverse?.reversalHistory?.[0]).toMatchObject({
        kind: "invoice-payment",
        reason: "Matched to wrong invoice",
      });

      // Re-match the same deposit to inv2 cleanly.
      await payments.matchPayment(userId, companyId, {
        approvalId: randomUUID(),
        transactionId: deposit.id,
        evidenceHash: deposit.evidenceHash,
        invoiceId: inv2.id,
        invoiceVersion: inv2.version,
      });
      expect(
        (await invoices.loadInvoice(userId, companyId, inv2.id))?.invoice.payment?.lineId,
      ).toBe(deposit.id);

      // Void inv1 now that it is unpaid.
      const voided = await invoices.voidInvoice(
        userId,
        companyId,
        inv1.id,
        inv1.version,
        "Duplicate invoice raised in error",
      );
      expect(voided.voided?.reason).toBe("Duplicate invoice raised in error");

      // Voided invoice disappears from public link, P&L sales, Balance Sheet, and payment candidates,
      // while appearing with status "Void" in the Accountant Pack invoices.csv.
      expect(await invoices.getPublicInvoice(inv1.shareToken ?? "")).toBeNull();
      const pnl = await reports.loadProfitAndLoss(userId, companyId, {
        from: "2026-06-01",
        to: "2026-06-30",
      });
      expect(pnl.performance).toEqual([
        {
          currency: "GBP",
          income: serializeMoney({ currency: "GBP", minorUnits: 50000n }),
          expenses: serializeMoney({ currency: "GBP", minorUnits: 0n }),
          profit: serializeMoney({ currency: "GBP", minorUnits: 50000n }),
        },
      ]);
      const bs = await balanceSheets.loadBalanceSheet(userId, companyId, "2026-06-30");
      expect(bs.issues).toEqual([]);

      const pack = await exportsStore.exportAccountantPack(userId, companyId, {
        from: "2026-06-01",
        to: "2026-06-30",
      });
      const unzipped = unzipSync(pack.bytes);
      const invoicesCsv = strFromU8(unzipped["invoices.csv"] ?? new Uint8Array());
      expect(invoicesCsv).toContain(
        `"${inv1.number}","2026-06-01","2026-06-01","Acme Client Ltd","First sprint","GBP",500.00,"Void",""`,
      );
      expect(invoicesCsv).toContain(
        `"${inv2.number}","2026-06-02","2026-06-02","Acme Client Ltd","Second sprint","GBP",500.00,"Paid",`,
      );
    });

    it("reverses director loan advances and repayments while protecting repayment balance invariants", async () => {
      const txs = await importCsv([
        "2026-07-10,tx-dla-rep,TRANSFER,COMPLETED,To Founder,,Main GBP,GBP,-400.00,-400.00,GBP,-400.00,0.00,GBP,1100.00,",
        "2026-07-01,tx-dla-adv,TOPUP,COMPLETED,Founder loan,,Main GBP,GBP,1000.00,1000.00,GBP,1000.00,0.00,GBP,1500.00,",
      ]);
      const adv = txs.find((row) => row.transactionId === "tx-dla-adv");
      const rep = txs.find((row) => row.transactionId === "tx-dla-rep");
      if (!adv || !rep) throw new Error("Missing loan transactions");

      await loans.recordDirectorLoan(userId, companyId, {
        transactionId: adv.id,
        evidenceHash: adv.evidenceHash,
        approvalId: randomUUID(),
      });
      const preview = await loans.previewDirectorLoanRepayment(userId, companyId, {
        transactionId: rep.id,
        evidenceHash: rep.evidenceHash,
      });
      await loans.recordDirectorLoanRepayment(userId, companyId, {
        transactionId: rep.id,
        evidenceHash: rep.evidenceHash,
        expectedBefore: preview.before,
        partyId: preview.partyId,
        previewToken: preview.previewToken,
      });
      const refreshedLoans = await statements.listTransactions(userId, companyId);
      const advRecordId = refreshedLoans.find((row) => row.id === adv.id)?.directorLoanId ?? "";
      const repRecordId =
        refreshedLoans.find((row) => row.id === rep.id)?.directorLoanRepaymentId ?? "";

      // Reversing the advance while the £400 repayment depends on it must be rejected.
      await expect(
        loans.reverseDirectorLoanAdvance(userId, companyId, {
          transactionId: adv.id,
          evidenceHash: adv.evidenceHash,
          recordId: advRecordId,
          reason: "Entered by mistake",
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      // Reverse the repayment first -> succeeds, balance returns to £1,000 owed.
      await loans.reverseDirectorLoanRepayment(userId, companyId, {
        transactionId: rep.id,
        evidenceHash: rep.evidenceHash,
        recordId: repRecordId,
        reason: "Was a dividend instead",
      });
      const afterRepReverse = await loans.listDirectorLoanTotals(userId, companyId, "2026-07-31");
      expect(afterRepReverse[0]?.owed.minorUnits).toBe("100000");

      // Now reversing the advance succeeds -> balance drops to zero and both rows carry reversal history.
      await loans.reverseDirectorLoanAdvance(userId, companyId, {
        transactionId: adv.id,
        evidenceHash: adv.evidenceHash,
        recordId: advRecordId,
        reason: "Not a director loan",
      });
      const afterAdvReverse = await loans.listDirectorLoanTotals(userId, companyId, "2026-07-31");
      expect(afterAdvReverse).toEqual([]);

      const reloaded = await statements.listTransactions(userId, companyId);
      const reloadedAdv = reloaded.find((row) => row.id === adv.id);
      const reloadedRep = reloaded.find((row) => row.id === rep.id);
      expect(reloadedAdv?.directorLoan).toBe(false);
      expect(reloadedAdv?.reversalHistory?.[0]).toMatchObject({
        kind: "director-loan",
        reason: "Not a director loan",
      });
      expect(reloadedRep?.directorLoanRepayment).toBe(false);
      expect(reloadedRep?.reversalHistory?.[0]).toMatchObject({
        kind: "loan-repayment",
        reason: "Was a dividend instead",
      });
    });
  },
);
