import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createMoney } from "@ambial/core/money";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultCounterpartyForActor } from "../lib/parties";
import { migrate } from "../scripts/migrate.mjs";
import { balanceSheetStore } from "./balance-sheet/store";
import { bankRuleStore } from "./bank-rules/store";
import { bankSyncStore } from "./bank-sync/store";
import type {
  BankConnectorRegistryMap,
  OAuthBankTransactionConnector,
  TokenBankTransactionConnector,
} from "./bank-sync/types";
import { categoryStore } from "./categories/store";
import { companyStore } from "./company-store";
import { directorLoanStore } from "./director-loans/store";
import { expenseStore } from "./expenses/store";
import { statementStore } from "./imports/statement-store";
import { invoiceStore } from "./invoice-store";
import { openingBalanceStore } from "./opening-balances/store";
import { partyStore } from "./parties/store";
import { paymentStore } from "./payments/store";
import { periodLockStore } from "./period-locks/store";
import { personalExpenseStore } from "./personal-expenses/store";
import type { ReceiptBlobStore } from "./receipts/blob-store";
import { receiptStore } from "./receipts/store";
import { stripePayoutStore } from "./stripe-payouts/store";
import { bankTreatmentStore } from "./treatments/store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;
const REVOLUT_HEADER =
  "Date completed (UTC),ID,Type,State,Description,Reference,Account,Orig currency,Orig amount,Payment currency,Amount,Total amount,Fee,Fee currency,Balance,Exchange rate";

const TEST_ENCRYPTION_SECRET = "test-pr4-bank-sync-encryption-secret-32chars!";

const SELLER = {
  name: "Meridian Advisory Ltd",
  addressLine1: "14 Bishopsgate",
  addressLine2: "",
  city: "London",
  postalCode: "EC2N 4BQ",
  country: "United Kingdom",
  email: "billing@meridian.test",
  companyNumber: "12345678",
};

const BUYER = {
  id: "buyer-acme-1",
  name: "Acme Client Ltd",
  addressLine1: "22 Baker Street",
  addressLine2: "",
  city: "London",
  postalCode: "NW1 6XE",
  country: "United Kingdom",
  email: "ap@acme.test",
};

function makeRevolutCsv(
  rows: Array<{
    date: string;
    id: string;
    type: string;
    desc: string;
    amount: string;
    balance: string;
    currency?: string;
    account?: string;
  }>,
) {
  return [
    REVOLUT_HEADER,
    ...[...rows].reverse().map((row) => {
      const ccy = row.currency ?? "GBP";
      const acc = row.account ?? `Main ${ccy}`;
      return `${row.date},${row.id},${row.type},COMPLETED,${row.desc},,${acc},${ccy},${row.amount},${ccy},${row.amount},${row.amount},0.00,${ccy},${row.balance},`;
    }),
  ].join("\n");
}

function pdfFile(name: string, label: string) {
  return new File([Buffer.from(`%PDF-1.4\n${label}\n%%EOF`)], name, { type: "application/pdf" });
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

describe.skipIf(!databaseUrl)("Financial parties and mandatory write authorisation", () => {
  const schema = `parties_auth_${randomUUID().replaceAll("-", "")}`;
  let admin: Pool;
  let db: Pool;

  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    db = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    await migrate(db);
  });

  afterAll(async () => {
    await db?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  async function seedUser(pool: Pool, name: string, emailPrefix: string) {
    const id = randomUUID();
    await pool.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [id, name, `${emailPrefix}-${id.slice(0, 8)}@example.test`],
    );
    return id;
  }

  async function addMember(
    pool: Pool,
    companyId: string,
    userId: string,
    role: "owner" | "accountant" | "bookkeeper" | "viewer",
  ) {
    await pool.query("INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, $3)", [
      companyId,
      userId,
      role,
    ]);
  }

  it("manages company_party lifecycle, uniqueness, archiving, and settings.manage gating", async () => {
    const owner = await seedUser(db, "Alice Owner", "owner");
    const director2 = await seedUser(db, "Bob Director", "dir2");
    const accountant = await seedUser(db, "Carol Accountant", "acc");
    const bookkeeper = await seedUser(db, "Dan Bookkeeper", "bk");
    const viewer = await seedUser(db, "Eve Viewer", "vw");
    const outsider = await seedUser(db, "Frank Outsider", "out");

    const companies = companyStore(db);
    const parties = partyStore(db);

    const ltd = await companies.createCompany(owner, "Meridian Advisory Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const sole = await companies.createCompany(owner, "Alice Studio", {
      countryCode: "GB",
      businessType: "uk-sole-trader",
    });
    await addMember(db, ltd.id, director2, "owner");
    await addMember(db, ltd.id, accountant, "accountant");
    await addMember(db, ltd.id, bookkeeper, "bookkeeper");
    await addMember(db, ltd.id, viewer, "viewer");

    // Auto-seeded owner party matches entity kind
    const ltdParties = await parties.listParties(owner, ltd.id);
    expect(ltdParties).toHaveLength(1);
    expect(ltdParties[0]).toMatchObject({
      kind: "director",
      displayName: "Alice Owner",
      linkedUserId: owner,
      archived: false,
    });
    const soleParties = await parties.listParties(owner, sole.id);
    expect(soleParties).toHaveLength(1);
    expect(soleParties[0]).toMatchObject({
      kind: "owner",
      displayName: "Alice Owner",
      linkedUserId: owner,
    });

    // Owner creates linked director, non-user director, shareholder, and employee
    const linkedDir = await parties.createParty(owner, ltd.id, {
      kind: "director",
      displayName: "Bob Director",
      linkedUserId: director2,
    });
    const unlinkedDir = await parties.createParty(owner, ltd.id, {
      kind: "director",
      displayName: "Grace External Director",
      linkedUserId: null,
    });
    const employee = await parties.createParty(owner, ltd.id, {
      kind: "employee",
      displayName: "Henry Staff",
    });
    expect(unlinkedDir.linkedUserId).toBeNull();
    expect(employee.kind).toBe("employee");

    // Validation & uniqueness invariants
    await expect(
      parties.createParty(owner, ltd.id, { kind: "director", displayName: "   " }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      parties.createParty(owner, ltd.id, {
        kind: "director",
        displayName: "Outsider",
        linkedUserId: outsider,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      parties.createParty(owner, ltd.id, {
        kind: "shareholder",
        displayName: "Duplicate Bob",
        linkedUserId: director2,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Update displayName, kind, unlink, and archive
    const updated = await parties.updateParty(owner, ltd.id, linkedDir.id, {
      displayName: "Robert Director",
      kind: "shareholder",
      linkedUserId: null,
      archived: true,
    });
    expect(updated).toMatchObject({
      id: linkedDir.id,
      displayName: "Robert Director",
      kind: "shareholder",
      linkedUserId: null,
      archived: true,
    });
    // Default list omits archived; includeArchived returns them
    const activeOnly = await parties.listParties(viewer, ltd.id);
    expect(activeOnly.some((p) => p.id === linkedDir.id)).toBe(false);
    const withArchived = await parties.listParties(viewer, ltd.id, { includeArchived: true });
    expect(withArchived.some((p) => p.id === linkedDir.id)).toBe(true);

    // Cross-company update rejected
    await expect(
      parties.updateParty(owner, sole.id, unlinkedDir.id, { displayName: "Hijack" }),
    ).rejects.toMatchObject({ code: "not-found" });

    // Non-owner roles can read parties, cannot mutate them
    for (const nonOwner of [accountant, bookkeeper, viewer]) {
      expect(await parties.listParties(nonOwner, ltd.id)).toHaveLength(3);
      await expect(
        parties.createParty(nonOwner, ltd.id, { kind: "director", displayName: "Blocked" }),
      ).rejects.toMatchObject({ code: "validation" });
      await expect(
        parties.updateParty(nonOwner, ltd.id, unlinkedDir.id, { displayName: "Blocked" }),
      ).rejects.toMatchObject({ code: "validation" });
    }
  });

  it("separates bookkeeping actors from accounting counterparties across loans, personal expenses, opening balances, balance sheet, and concurrency", async () => {
    const owner = await seedUser(db, "Alice Director", "sep-owner");
    const bookkeeper = await seedUser(db, "Ben Bookkeeper", "sep-bk");

    const companies = companyStore(db);
    const categories = categoryStore(db);
    const parties = partyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const personal = personalExpenseStore(db);
    const openingBalances = openingBalanceStore(db);
    const balanceSheets = balanceSheetStore(db);

    const co = await companies.createCompany(owner, "Two Directors Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    await addMember(db, co.id, bookkeeper, "bookkeeper");
    const [aliceParty] = await parties.listParties(owner, co.id);
    if (!aliceParty) throw new Error("Expected seeded owner party");
    const seededCats = (await categories.loadCategories(owner, co.id)).items;
    const travelCat = must(
      seededCats.find((c) => c.id === "travel") ?? seededCats[0],
      "travel category",
    );
    const subCat = must(
      seededCats.find((c) => c.id === "subscriptions") ?? seededCats[1],
      "subscriptions category",
    );
    const officeCat = must(
      seededCats.find((c) => c.id === "office") ?? seededCats[0],
      "office category",
    );

    const csv = makeRevolutCsv([
      {
        date: "2026-04-01",
        id: "sep-adv-1",
        type: "TOPUP",
        desc: "Alice loan in",
        amount: "100.00",
        balance: "100.00",
      },
      {
        date: "2026-04-05",
        id: "sep-rep-1",
        type: "TRANSFER",
        desc: "Repay Alice",
        amount: "-40.00",
        balance: "60.00",
      },
      {
        date: "2026-04-06",
        id: "sep-adv-2",
        type: "TOPUP",
        desc: "Non-user director loan in",
        amount: "200.00",
        balance: "260.00",
      },
      {
        date: "2026-04-07",
        id: "sep-rep-2",
        type: "TRANSFER",
        desc: "Repay non-user director",
        amount: "-50.00",
        balance: "210.00",
      },
      {
        date: "2026-04-08",
        id: "sep-race-1",
        type: "TRANSFER",
        desc: "Concurrent repay 1",
        amount: "-100.00",
        balance: "110.00",
      },
      {
        date: "2026-04-08",
        id: "sep-race-2",
        type: "TRANSFER",
        desc: "Concurrent repay 2",
        amount: "-100.00",
        balance: "10.00",
      },
    ]);
    const preview = await statements.preview(bookkeeper, co.id, csv);
    await statements.confirm(bookkeeper, co.id, csv, preview.fileHash);
    const txs = await statements.listTransactions(bookkeeper, co.id);
    const txById = (sourceId: string) => {
      const found = txs.find((t) => t.transactionId === sourceId);
      if (!found) throw new Error(`Missing tx ${sourceId}`);
      return found;
    };

    // 1) Single active director: bookkeeper omits partyId -> resolves unambiguously to Alice, NOT bookkeeper
    const adv1 = txById("sep-adv-1");
    await loans.recordDirectorLoan(bookkeeper, co.id, {
      transactionId: adv1.id,
      evidenceHash: adv1.evidenceHash,
      approvalId: randomUUID(),
    });
    const advRow = await db.query<{
      party_id: string;
      lender_user_id: string | null;
      approved_by: string;
    }>(
      "SELECT party_id, lender_user_id, approved_by FROM director_loan_advance WHERE company_id = $1 AND transaction_id = $2",
      [co.id, adv1.id],
    );
    expect(advRow.rows[0]).toEqual({
      party_id: aliceParty.id,
      lender_user_id: owner,
      approved_by: bookkeeper,
    });

    // Bookkeeper records personal expense without partyId -> resolves to Alice; recorded_by = bookkeeper
    const peApprovalId = randomUUID();
    const pe1 = await personal.recordPersonalExpense(bookkeeper, co.id, {
      approvalId: peApprovalId,
      supplier: "Trainline",
      date: "2026-04-03",
      amount: { currency: "GBP", minorUnits: "2000" },
      category: travelCat.id,
      categoryName: travelCat.name,
      purpose: "Client visit",
      receiptId: null,
    });
    expect(pe1.partyId).toBe(aliceParty.id);
    expect(pe1.paidByName).toBe("Alice Director");
    const peDb = await db.query<{
      party_id: string;
      paid_by: string | null;
      recorded_by: string;
    }>("SELECT party_id, paid_by, recorded_by FROM personal_expense WHERE id = $1", [pe1.id]);
    expect(peDb.rows[0]).toEqual({
      party_id: aliceParty.id,
      paid_by: owner,
      recorded_by: bookkeeper,
    });

    // Idempotent retry by same bookkeeper succeeds
    const pe1Retry = await personal.recordPersonalExpense(bookkeeper, co.id, {
      approvalId: peApprovalId,
      supplier: "Trainline",
      date: "2026-04-03",
      amount: { currency: "GBP", minorUnits: "2000" },
      category: travelCat.id,
      categoryName: travelCat.name,
      purpose: "Client visit",
      receiptId: null,
    });
    expect(pe1Retry.id).toBe(pe1.id);

    // Bookkeeper previews & records repayment without partyId -> sees Alice's £120.00 balance
    const rep1 = txById("sep-rep-1");
    const repPreview = await loans.previewDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: rep1.id,
      evidenceHash: rep1.evidenceHash,
    });
    expect(repPreview).toMatchObject({
      before: { currency: "GBP", minorUnits: "12000" },
      repayment: { currency: "GBP", minorUnits: "4000" },
      after: { currency: "GBP", minorUnits: "8000" },
      eligible: true,
      partyId: aliceParty.id,
      partyName: "Alice Director",
    });
    await loans.recordDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: rep1.id,
      evidenceHash: rep1.evidenceHash,
      expectedBefore: { currency: "GBP", minorUnits: "12000" },
      partyId: repPreview.partyId,
      previewToken: repPreview.previewToken,
    });

    // 2) Add a second director with NO user account (linkedUserId = null)
    const externalDir = await parties.createParty(owner, co.id, {
      kind: "director",
      displayName: "Non-User Director B",
      linkedUserId: null,
    });

    // Retrying same personal expense approvalId with a DIFFERENT partyId raises conflict
    await expect(
      personal.recordPersonalExpense(bookkeeper, co.id, {
        approvalId: peApprovalId,
        partyId: externalDir.id,
        supplier: "Trainline",
        date: "2026-04-03",
        amount: { currency: "GBP", minorUnits: "2000" },
        category: travelCat.id,
        categoryName: travelCat.name,
        purpose: "Client visit",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Now that 2 active directors exist, bookkeeper omitting partyId MUST fail closed
    const adv2 = txById("sep-adv-2");
    await expect(
      loans.recordDirectorLoan(bookkeeper, co.id, {
        transactionId: adv2.id,
        evidenceHash: adv2.evidenceHash,
        approvalId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      personal.recordPersonalExpense(bookkeeper, co.id, {
        approvalId: randomUUID(),
        supplier: "Coffee Co",
        date: "2026-04-06",
        amount: { currency: "GBP", minorUnits: "1000" },
        category: travelCat.id,
        categoryName: travelCat.name,
        purpose: "Ambiguous director",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Explicit partyId for non-user Director B works end-to-end with NULL lender_user_id / paid_by
    await loans.recordDirectorLoan(bookkeeper, co.id, {
      transactionId: adv2.id,
      evidenceHash: adv2.evidenceHash,
      approvalId: randomUUID(),
      partyId: externalDir.id,
    });
    const adv2Db = await db.query<{
      party_id: string;
      lender_user_id: string | null;
      approved_by: string;
    }>(
      "SELECT party_id, lender_user_id, approved_by FROM director_loan_advance WHERE company_id = $1 AND transaction_id = $2",
      [co.id, adv2.id],
    );
    expect(adv2Db.rows[0]).toEqual({
      party_id: externalDir.id,
      lender_user_id: null,
      approved_by: bookkeeper,
    });

    const peB = await personal.recordPersonalExpense(bookkeeper, co.id, {
      approvalId: randomUUID(),
      partyId: externalDir.id,
      supplier: "Cloud Host",
      date: "2026-04-06",
      amount: { currency: "GBP", minorUnits: "3000" },
      category: subCat.id,
      categoryName: subCat.name,
      purpose: "Director B card",
      receiptId: null,
    });
    expect(peB.partyId).toBe(externalDir.id);
    expect(peB.paidByName).toBe("Non-User Director B");

    const rep2 = txById("sep-rep-2");
    const rep2Preview = await loans.previewDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: rep2.id,
      evidenceHash: rep2.evidenceHash,
      partyId: externalDir.id,
    });
    await loans.recordDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: rep2.id,
      evidenceHash: rep2.evidenceHash,
      partyId: rep2Preview.partyId,
      expectedBefore: rep2Preview.before,
      previewToken: rep2Preview.previewToken,
    });

    // 3) Opening balances per party + Balance Sheet separation (payables vs receivables)
    // Alice currently owed £80.00; add +£20.00 opening -> £100.00 payable
    // Director B currently owed £180.00 with a £50 repayment; trying to set -£300 opening would violate
    // repayment coverage so it must be rejected with conflict.
    await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: aliceParty.id,
      asOfDate: "2026-03-31",
      currency: "GBP",
      amount: "20.00",
      operationId: randomUUID(),
    });
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "director-loan",
        partyId: externalDir.id,
        asOfDate: "2026-03-31",
        currency: "GBP",
        amount: "-300.00",
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Director C (non-user) owes the company £120.00 (overdrawn DLA opening balance -£120.00)
    const overdrawnDir = await parties.createParty(owner, co.id, {
      kind: "director",
      displayName: "Overdrawn Director C",
      linkedUserId: null,
    });
    await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: overdrawnDir.id,
      asOfDate: "2026-03-31",
      currency: "GBP",
      amount: "-120.00",
      operationId: randomUUID(),
    });

    const sheet = await balanceSheets.loadBalanceSheet(owner, co.id, "2026-04-07");
    expect(sheet.currencies).toEqual(["GBP"]);
    expect(sheet.issues).toEqual([]);
    const directorReceivable = sheet.lines.find((line) => line.account === "director-receivable");
    const directorPayable = sheet.lines.find((line) => line.account === "director-payable");
    // Director C net (-£120) -> receivable asset of £120.00
    // Alice (+£100) + Director B (+£180) -> payable liability of £280.00 (never netted against Director C!)
    expect(directorReceivable?.amount).toEqual({
      currency: "GBP",
      minorUnits: "12000",
    });
    expect(directorPayable?.amount).toEqual({
      currency: "GBP",
      minorUnits: "28000",
    });

    // 4) Concurrent repayments by TWO different actors (owner + bookkeeper) targeting the SAME partyId
    //    must serialise on (companyId, partyId, currency) so only one succeeds against Alice's £100.00!
    const race1 = txById("sep-race-1");
    const race2 = txById("sep-race-2");
    const race1Preview = await loans.previewDirectorLoanRepayment(owner, co.id, {
      transactionId: race1.id,
      evidenceHash: race1.evidenceHash,
      partyId: aliceParty.id,
    });
    const race2Preview = await loans.previewDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: race2.id,
      evidenceHash: race2.evidenceHash,
      partyId: aliceParty.id,
    });
    const raceOutcomes = await Promise.allSettled([
      loans.recordDirectorLoanRepayment(owner, co.id, {
        transactionId: race1.id,
        evidenceHash: race1.evidenceHash,
        partyId: race1Preview.partyId,
        expectedBefore: race1Preview.before,
        previewToken: race1Preview.previewToken,
      }),
      loans.recordDirectorLoanRepayment(bookkeeper, co.id, {
        transactionId: race2.id,
        evidenceHash: race2.evidenceHash,
        partyId: race2Preview.partyId,
        expectedBefore: race2Preview.before,
        previewToken: race2Preview.previewToken,
      }),
    ]);
    expect(raceOutcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const raceRejected = raceOutcomes.find((r) => r.status === "rejected");
    expect(raceRejected).toMatchObject({ reason: { code: "conflict" } });
    const raceSavedCount = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM active_director_loan_repayment WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
      [co.id, [race1.id, race2.id]],
    );
    expect(raceSavedCount.rows[0]?.count).toBe(1);

    // 5) Archiving Director B blocks NEW bookings for them while keeping history visible & reversals allowed
    await parties.updateParty(owner, co.id, externalDir.id, { archived: true });
    await expect(
      personal.recordPersonalExpense(bookkeeper, co.id, {
        approvalId: randomUUID(),
        partyId: externalDir.id,
        supplier: "Blocked Co",
        date: "2026-04-09",
        amount: { currency: "GBP", minorUnits: "1500" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Archived director",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "director-loan",
        partyId: externalDir.id,
        asOfDate: "2026-03-31",
        currency: "GBP",
        amount: "1.00",
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Report still shows archived Director B's historical entries
    const report = await loans.loadDirectorLoanReport(owner, co.id, "2026-04-30");
    expect(report.entries.some((e) => e.partyId === externalDir.id)).toBe(true);
    // Reversal of existing entry for archived Director B still works
    await personal.reversePersonalExpense(bookkeeper, co.id, {
      expenseId: peB.id,
      amount: peB.amount,
      reason: "Correction after archiving",
    });
  });

  it("enforces the full 4-role permission matrix across all write stores, external I/O pre-flights, and scheduled sync demotion", async () => {
    const owner = await seedUser(db, "Matrix Owner", "mx-owner");
    const accountant = await seedUser(db, "Matrix Accountant", "mx-acc");
    const bookkeeper = await seedUser(db, "Matrix Bookkeeper", "mx-bk");
    const viewer = await seedUser(db, "Matrix Viewer", "mx-vw");

    const companies = companyStore(db);
    const categories = categoryStore(db);
    const parties = partyStore(db);
    const openingBalances = openingBalanceStore(db);
    const periodLocks = periodLockStore(db);
    const statements = statementStore(db);
    const expenses = expenseStore(db);
    const treatments = bankTreatmentStore(db);
    const invoices = invoiceStore(db);
    const payments = paymentStore(db);
    const stripePayouts = stripePayoutStore(db);
    const bankRules = bankRuleStore(db);
    const loans = directorLoanStore(db);
    const personal = personalExpenseStore(db);

    const blobPut = vi.fn().mockResolvedValue(undefined);
    const blobGet = vi.fn().mockResolvedValue(Buffer.from("%PDF-1.4\nBlob\n%%EOF"));
    const mockBlobStore: ReceiptBlobStore = {
      prefix: "test",
      put: blobPut,
      get: blobGet,
    };
    const extractSpy = vi.fn().mockResolvedValue(null);
    const receipts = receiptStore(db, mockBlobStore, { id: "spy-extractor", extract: extractSpy });
    const dbReceipts = receiptStore(db, null, { id: "spy-extractor", extract: extractSpy });

    const tokenValidateSpy = vi.fn().mockResolvedValue({
      displayName: "Mock Bank",
      principalId: "principal-1",
      accounts: [
        {
          externalAccountId: "ext-acc-1",
          accountName: "Mock Current",
          currency: "GBP" as const,
          latestBalanceMinorUnits: 50000n,
        },
      ],
    });
    const tokenSyncSpy = vi.fn().mockResolvedValue({
      transactions: [
        {
          externalId: "sync-tx-1",
          completedDate: "2026-04-12",
          amount: createMoney(-1500n, "GBP"),
          description: "Synced SaaS",
          reference: "SYNC1",
        },
      ],
      latestBalanceMinorUnits: 48500n,
    });
    const mockTokenConnector: TokenBankTransactionConnector = {
      descriptor: {
        id: "starling",
        name: "Mock Starling",
        authKind: "token",
        dataKind: "bank-transactions",
        available: true,
        setupHint: "",
        docsUrl: "",
      },
      authKind: "token",
      dataKind: "bank-transactions",
      statementProvider: "starling",
      validateAndDiscover: tokenValidateSpy,
      syncAccount: tokenSyncSpy,
    };
    const oauthListSpy = vi.fn().mockResolvedValue([]);
    const oauthStartSpy = vi.fn().mockResolvedValue({
      authUrl: "https://bank.example.test/auth",
      state: "unused",
    });
    const mockOAuthConnector: OAuthBankTransactionConnector = {
      descriptor: {
        id: "enable-banking",
        name: "Mock Open Banking",
        authKind: "oauth",
        dataKind: "bank-transactions",
        available: true,
        setupHint: "",
        docsUrl: "",
      },
      authKind: "oauth",
      dataKind: "bank-transactions",
      statementProvider: "enable-banking",
      listInstitutions: oauthListSpy,
      startAuthorization: oauthStartSpy,
      completeAuthorization: vi.fn(),
      syncAccount: vi.fn(),
    };
    const registry: BankConnectorRegistryMap = {
      starling: mockTokenConnector,
      "enable-banking": mockOAuthConnector,
    };
    let clock = new Date("2026-04-15T10:00:00Z");
    const bankSync = bankSyncStore(db, {
      registry,
      encryptionSecret: TEST_ENCRYPTION_SECRET,
      appBaseUrl: "https://ambial.example.test",
      now: () => clock,
    });

    const co = await companies.createCompany(owner, "Role Matrix Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    await addMember(db, co.id, accountant, "accountant");
    await addMember(db, co.id, bookkeeper, "bookkeeper");
    await addMember(db, co.id, viewer, "viewer");

    // Seed baseline data as owner
    const matrixCats = (await categories.loadCategories(owner, co.id)).items;
    const subCat = must(
      matrixCats.find((c) => c.id === "subscriptions") ?? matrixCats[0],
      "subscriptions category",
    );
    const officeCat = must(
      matrixCats.find((c) => c.id === "office") ?? matrixCats[1],
      "office category",
    );

    await invoices.saveSeller(owner, co.id, SELLER);
    const seedCsv = makeRevolutCsv([
      {
        date: "2026-04-02",
        id: "mx-exp-1",
        type: "CARD_PAYMENT",
        desc: "Hosting",
        amount: "-50.00",
        balance: "950.00",
      },
      {
        date: "2026-04-03",
        id: "mx-exp-2",
        type: "CARD_PAYMENT",
        desc: "Domain",
        amount: "-25.00",
        balance: "925.00",
      },
      {
        date: "2026-04-04",
        id: "mx-in-1",
        type: "TRANSFER",
        desc: "Client payment",
        amount: "120.00",
        balance: "1045.00",
      },
      {
        date: "2026-04-05",
        id: "mx-loan-1",
        type: "TOPUP",
        desc: "Director funding",
        amount: "300.00",
        balance: "1345.00",
      },
    ]);
    const seedPrev = await statements.preview(owner, co.id, seedCsv);
    await statements.confirm(owner, co.id, seedCsv, seedPrev.fileHash);
    const txs = await statements.listTransactions(owner, co.id);
    const txExp1 = must(
      txs.find((t) => t.transactionId === "mx-exp-1"),
      "txExp1",
    );
    const txExp2 = must(
      txs.find((t) => t.transactionId === "mx-exp-2"),
      "txExp2",
    );
    const txIn1 = must(
      txs.find((t) => t.transactionId === "mx-in-1"),
      "txIn1",
    );
    const txLoan1 = must(
      txs.find((t) => t.transactionId === "mx-loan-1"),
      "txLoan1",
    );

    await expenses.recordExpense(owner, co.id, {
      approvalId: randomUUID(),
      transactionId: txExp1.id,
      evidenceHash: txExp1.evidenceHash,
      category: subCat.id,
      categoryName: subCat.name,
    });
    const draft = await invoices.createDraft(owner, co.id, {
      seller: SELLER,
      customer: BUYER.name,
      buyer: BUYER,
      description: "Consulting",
      amount: "120.00",
      currency: "GBP",
      issueDate: "2026-04-01",
      dueDate: "2026-04-30",
    });
    const issued = await invoices.issue(owner, co.id, draft.id, draft.version, draft.invoice);
    const existingRule = await bankRules.createBankRule(owner, co.id, {
      name: "Hosting Rule",
      enabled: true,
      autoApprove: false,
      matchField: "description",
      matchOperator: "contains",
      matchValue: "Hosting",
      categoryId: subCat.id,
    });
    const existingReceipt = await receipts.uploadReceipt(
      owner,
      co.id,
      pdfFile("owner-seed.pdf", "Owner Seed"),
    );
    const existingPersonal = await personal.recordPersonalExpense(owner, co.id, {
      approvalId: randomUUID(),
      supplier: "Owner Shop",
      date: "2026-04-02",
      amount: { currency: "GBP", minorUnits: "1500" },
      category: officeCat.id,
      categoryName: officeCat.name,
      purpose: "Pens",
      receiptId: null,
    });
    const { connection } = await bankSync.connectTokenFeed(owner, co.id, {
      connectorId: "starling",
      token: "starling-secret-token",
    });
    tokenValidateSpy.mockClear();
    blobPut.mockClear();
    extractSpy.mockClear();

    const denied = {
      code: "validation",
      message: expect.stringMatching(/do not have permission/i),
    };

    // 1) VIEWER: rejected on EVERY write across EVERY store (with valid inputs and zero external I/O!)
    const validStripeCsv = [
      "automatic_payout_id,automatic_payout_effective_at,balance_transaction_id,created,reporting_category,currency,gross,fee,net,description",
      "po_viewer_1,2026-04-10 08:00:00,txn_viewer_1,2026-04-09 12:00:00,charge,gbp,100.00,2.50,97.50,Order 1",
    ].join("\n");
    const validStripePrev = await stripePayouts.previewPayouts(viewer, co.id, validStripeCsv);
    const freshCsv = makeRevolutCsv([
      {
        date: "2026-04-10",
        id: "mx-viewer-blocked",
        type: "CARD_PAYMENT",
        desc: "Blocked",
        amount: "-10.00",
        balance: "900.00",
      },
    ]);
    const freshPrev = await statements.preview(viewer, co.id, freshCsv);
    await expect(
      categories.saveCompanySettings(viewer, co.id, { reportingCurrency: "EUR" }),
    ).rejects.toMatchObject(denied);
    await expect(
      parties.createParty(viewer, co.id, { kind: "director", displayName: "Viewer Dir" }),
    ).rejects.toMatchObject(denied);
    await expect(
      openingBalances.saveOpeningBalance(viewer, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        asOfDate: "2026-03-31",
        currency: "GBP",
        amount: "10.00",
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject(denied);
    await expect(
      periodLocks.updateLockDate(viewer, co.id, { lockDate: "2026-03-31" }),
    ).rejects.toMatchObject(denied);
    await expect(invoices.saveSeller(viewer, co.id, SELLER)).rejects.toMatchObject(denied);
    await expect(invoices.saveCustomer(viewer, co.id, BUYER)).rejects.toMatchObject(denied);
    await expect(
      invoices.createDraft(viewer, co.id, {
        seller: SELLER,
        customer: BUYER.name,
        buyer: BUYER,
        description: "Blocked",
        amount: "50.00",
        currency: "GBP",
        issueDate: "2026-04-10",
        dueDate: "2026-05-10",
      }),
    ).rejects.toMatchObject(denied);
    await expect(
      invoices.voidInvoice(viewer, co.id, issued.id, issued.version, "Blocked"),
    ).rejects.toMatchObject(denied);
    await expect(
      invoices.issueCreditNote(viewer, co.id, issued.id, issued.version, {
        issueDate: "2026-04-10",
        reason: "Blocked",
      }),
    ).rejects.toMatchObject(denied);
    await expect(
      statements.confirm(viewer, co.id, freshCsv, freshPrev.fileHash),
    ).rejects.toMatchObject(denied);
    await expect(
      expenses.recordExpense(viewer, co.id, {
        approvalId: randomUUID(),
        transactionId: txExp2.id,
        evidenceHash: txExp2.evidenceHash,
        category: subCat.id,
        categoryName: subCat.name,
      }),
    ).rejects.toMatchObject(denied);
    await expect(
      expenses.changeExpenseCategories(viewer, co.id, {
        approvalId: randomUUID(),
        category: officeCat.id,
        categoryName: officeCat.name,
        transactions: [
          {
            transactionId: txExp1.id,
            evidenceHash: txExp1.evidenceHash,
            category: subCat.id,
            categoryName: subCat.name,
            categoryRevision: 0,
            approvalGeneration: 1,
          },
        ],
      }),
    ).rejects.toMatchObject(denied);
    await expect(
      treatments.reverseExpense(viewer, co.id, {
        transactionId: txExp1.id,
        evidenceHash: txExp1.evidenceHash,
        approvalGeneration: 1,
        reason: "Viewer blocked",
      }),
    ).rejects.toMatchObject(denied);
    await expect(
      payments.matchPayment(viewer, co.id, {
        approvalId: randomUUID(),
        transactionId: txIn1.id,
        evidenceHash: txIn1.evidenceHash,
        invoiceId: issued.id,
        invoiceVersion: issued.version,
      }),
    ).rejects.toMatchObject(denied);
    await expect(
      stripePayouts.confirmPayouts(viewer, co.id, validStripeCsv, validStripePrev.fileHash),
    ).rejects.toMatchObject(denied);
    expect(
      (await db.query("SELECT id FROM stripe_payout_batch WHERE company_id = $1", [co.id]))
        .rowCount,
    ).toBe(0);
    await expect(
      bankRules.updateBankRule(viewer, co.id, existingRule.id, {
        name: "Viewer Hack",
        enabled: true,
        autoApprove: false,
        matchField: "description",
        matchOperator: "contains",
        matchValue: "Hosting",
        categoryId: subCat.id,
      }),
    ).rejects.toMatchObject(denied);
    await expect(bankRules.deleteBankRule(viewer, co.id, existingRule.id)).rejects.toMatchObject(
      denied,
    );
    await expect(
      loans.recordDirectorLoan(viewer, co.id, {
        transactionId: txLoan1.id,
        evidenceHash: txLoan1.evidenceHash,
        approvalId: randomUUID(),
      }),
    ).rejects.toMatchObject(denied);
    await expect(
      personal.reversePersonalExpense(viewer, co.id, {
        expenseId: existingPersonal.id,
        amount: existingPersonal.amount,
        reason: "Viewer blocked",
      }),
    ).rejects.toMatchObject(denied);
    // Receipt upload by viewer MUST block BEFORE extraction AND before blobStore.put (both storage modes!)
    await expect(
      receipts.uploadReceipt(viewer, co.id, pdfFile("viewer-blocked.pdf", "Viewer Blocked")),
    ).rejects.toMatchObject(denied);
    await expect(
      dbReceipts.uploadReceipt(
        viewer,
        co.id,
        pdfFile("viewer-blocked-db.pdf", "Viewer Blocked DB"),
      ),
    ).rejects.toMatchObject(denied);
    expect(extractSpy).not.toHaveBeenCalled();
    expect(blobPut).not.toHaveBeenCalled();
    await expect(
      receipts.setReceiptLink(viewer, co.id, existingReceipt.id, null, txExp1.id),
    ).rejects.toMatchObject(denied);
    await expect(
      receipts.dismissReceiptMatch(viewer, co.id, existingReceipt.id, txExp1.id),
    ).rejects.toMatchObject(denied);
    await expect(
      receipts.updateReceiptMetadata(viewer, co.id, existingReceipt.id, { supplier: "Blocked" }),
    ).rejects.toMatchObject(denied);
    await expect(
      receipts.rescanReceiptMetadata(viewer, co.id, existingReceipt.id),
    ).rejects.toMatchObject(denied);
    // Bank sync operations by viewer MUST block BEFORE any outbound connector HTTP call!
    await expect(
      bankSync.connectTokenFeed(viewer, co.id, { connectorId: "starling", token: "tok" }),
    ).rejects.toMatchObject({ reason: "insufficient_permission" });
    expect(tokenValidateSpy).not.toHaveBeenCalled();
    await expect(
      bankSync.listOAuthInstitutions(viewer, co.id, "enable-banking", "GB"),
    ).rejects.toMatchObject({ reason: "insufficient_permission" });
    expect(oauthListSpy).not.toHaveBeenCalled();
    await expect(
      bankSync.startOAuthConnection(viewer, co.id, {
        connectorId: "enable-banking",
        institutionId: "Starling",
        countryCode: "GB",
      }),
    ).rejects.toMatchObject({ reason: "insufficient_permission" });
    expect(oauthStartSpy).not.toHaveBeenCalled();
    await expect(bankSync.syncConnection(viewer, co.id, connection.id)).rejects.toMatchObject({
      reason: "insufficient_permission",
    });
    const firstConnAccount = must(connection.accounts[0], "connected bank account");
    await expect(
      bankSync.toggleAccountSync(viewer, co.id, connection.id, firstConnAccount.id, false),
    ).rejects.toMatchObject({ reason: "insufficient_permission" });
    await expect(bankSync.disconnectConnection(viewer, co.id, connection.id)).rejects.toMatchObject(
      { reason: "insufficient_permission" },
    );

    // 2) BOOKKEEPER: allowed on bookkeeping + invoices + manual sync; blocked on settings.manage & periodLock.manage
    await expenses.recordExpense(bookkeeper, co.id, {
      approvalId: randomUUID(),
      transactionId: txExp2.id,
      evidenceHash: txExp2.evidenceHash,
      category: subCat.id,
      categoryName: subCat.name,
    });
    const bkDraft = await invoices.createDraft(bookkeeper, co.id, {
      seller: SELLER,
      customer: BUYER.name,
      buyer: BUYER,
      description: "Bookkeeper invoice",
      amount: "80.00",
      currency: "GBP",
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
    });
    const bkIssued = await invoices.issue(
      bookkeeper,
      co.id,
      bkDraft.id,
      bkDraft.version,
      bkDraft.invoice,
    );
    await invoices.voidInvoice(bookkeeper, co.id, bkIssued.id, bkIssued.version, "Test void");
    const bkSyncResult = await bankSync.syncConnection(bookkeeper, co.id, connection.id);
    expect(bkSyncResult.status).toBe("succeeded");

    await expect(
      categories.saveCompanySettings(bookkeeper, co.id, { reportingCurrency: "EUR" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(invoices.saveSeller(bookkeeper, co.id, SELLER)).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      periodLocks.updateLockDate(bookkeeper, co.id, { lockDate: "2026-03-31" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      bankSync.connectTokenFeed(bookkeeper, co.id, { connectorId: "starling", token: "tok" }),
    ).rejects.toMatchObject({ reason: "insufficient_permission" });
    await expect(
      bankSync.disconnectConnection(bookkeeper, co.id, connection.id),
    ).rejects.toMatchObject({ reason: "insufficient_permission" });

    // 3) ACCOUNTANT: allowed on periodLock.manage, rejected on settings.manage
    const lockUpdated = await periodLocks.updateLockDate(accountant, co.id, {
      lockDate: "2026-03-31",
    });
    expect(lockUpdated.lockDate).toBe("2026-03-31");
    await expect(
      categories.saveCompanySettings(accountant, co.id, { reportingCurrency: "EUR" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(invoices.saveSeller(accountant, co.id, SELLER)).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      bankSync.disconnectConnection(accountant, co.id, connection.id),
    ).rejects.toMatchObject({ reason: "insufficient_permission" });

    // 4) Scheduled sync demotion:
    //    (a) Demoted BEFORE syncAccount -> pauses auto-sync to needs-reauth
    await db.query(
      "UPDATE company_member SET role = 'viewer' WHERE company_id = $1 AND user_id = $2",
      [co.id, owner],
    );
    clock = new Date("2026-04-15T12:00:00Z"); // past next_sync_at
    const dueResult = await bankSync.syncDueConnections(10);
    expect(dueResult.failed).toBe(1);
    const connState = await db.query<{ status: string; next_sync_at: Date | null }>(
      "SELECT status, next_sync_at FROM bank_connection WHERE id = $1",
      [connection.id],
    );
    expect(connState.rows[0]).toEqual({ status: "needs-reauth", next_sync_at: null });

    //    (b) Demoted DURING a failing syncAccount call -> audit catch MUST rethrow permission loss so
    //        syncDueConnections still transitions the connection to needs-reauth instead of leaving it active!
    await db.query(
      "UPDATE company_member SET role = 'owner' WHERE company_id = $1 AND user_id = $2",
      [co.id, owner],
    );
    await db.query(
      "UPDATE bank_connection SET status = 'active', next_sync_at = $2 WHERE id = $1",
      [connection.id, new Date("2026-04-15T13:00:00Z")],
    );
    tokenSyncSpy.mockImplementationOnce(async () => {
      await db.query(
        "UPDATE company_member SET role = 'viewer' WHERE company_id = $1 AND user_id = $2",
        [co.id, owner],
      );
      throw new Error("Simulated provider network blip during mid-sync demotion");
    });
    clock = new Date("2026-04-15T14:00:00Z");
    const midFailResult = await bankSync.syncDueConnections(10);
    expect(midFailResult.failed).toBe(1);
    const midFailState = await db.query<{ status: string; next_sync_at: Date | null }>(
      "SELECT status, next_sync_at FROM bank_connection WHERE id = $1",
      [connection.id],
    );
    expect(midFailState.rows[0]).toEqual({ status: "needs-reauth", next_sync_at: null });
  });

  it("prevents counterparty misallocation across equal-balance switches, archived linked parties, stale reversals, and bigint extremes", async () => {
    const ownerA = await seedUser(db, "Director Alpha", "adv-a");
    const bookkeeper = await seedUser(db, "Delegated Bookkeeper", "adv-bk");

    const companies = companyStore(db);
    const parties = partyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const personal = personalExpenseStore(db);
    const openingBalances = openingBalanceStore(db);
    const categories = categoryStore(db);

    const co = await companies.createCompany(ownerA, "Counterparty Guard Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    await addMember(db, co.id, bookkeeper, "bookkeeper");
    const [partyA] = await parties.listParties(ownerA, co.id);
    if (!partyA) throw new Error("Expected owner A party");
    const partyB = await parties.createParty(ownerA, co.id, {
      kind: "director",
      displayName: "Director Beta",
      linkedUserId: null,
    });
    const officeCat = must(
      (await categories.loadCategories(ownerA, co.id)).items.find((c) => c.id === "office"),
      "office category",
    );

    const csv = makeRevolutCsv([
      {
        date: "2026-04-01",
        id: "cg-adv-a",
        type: "TOPUP",
        desc: "Alpha advance",
        amount: "100.00",
        balance: "100.00",
      },
      {
        date: "2026-04-01",
        id: "cg-adv-b",
        type: "TOPUP",
        desc: "Beta advance",
        amount: "100.00",
        balance: "200.00",
      },
      {
        date: "2026-04-05",
        id: "cg-rep-switch",
        type: "TRANSFER",
        desc: "Repay £10",
        amount: "-10.00",
        balance: "190.00",
      },
      {
        date: "2026-04-06",
        id: "cg-rep-stale",
        type: "TRANSFER",
        desc: "Repay £20",
        amount: "-20.00",
        balance: "170.00",
      },
    ]);
    const prev = await statements.preview(ownerA, co.id, csv);
    await statements.confirm(ownerA, co.id, csv, prev.fileHash);
    const txs = await statements.listTransactions(ownerA, co.id);
    const tx = (src: string) =>
      must(
        txs.find((r) => r.transactionId === src),
        src,
      );

    await loans.recordDirectorLoan(ownerA, co.id, {
      transactionId: tx("cg-adv-a").id,
      evidenceHash: tx("cg-adv-a").evidenceHash,
      approvalId: randomUUID(),
      partyId: partyA.id,
    });
    await loans.recordDirectorLoan(ownerA, co.id, {
      transactionId: tx("cg-adv-b").id,
      evidenceHash: tx("cg-adv-b").evidenceHash,
      approvalId: randomUUID(),
      partyId: partyB.id,
    });

    // 1) Active-active equal-balance counterparty substitution guard (M1), archived-party guard (H1/H2/H3):
    //    Bookkeeper previews £10 repayment against Alpha (£100 balance).
    //    Both Alpha and Beta are active with £100 balances. Submitting Alpha's previewToken with Beta's partyId
    //    MUST be rejected with conflict!
    const repSwitch = tx("cg-rep-switch");
    const previewAlpha = await loans.previewDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: repSwitch.id,
      evidenceHash: repSwitch.evidenceHash,
      partyId: partyA.id,
    });
    expect(previewAlpha.partyId).toBe(partyA.id);
    expect(previewAlpha.partyName).toBe("Director Alpha");

    await expect(
      loans.recordDirectorLoanRepayment(bookkeeper, co.id, {
        transactionId: repSwitch.id,
        evidenceHash: repSwitch.evidenceHash,
        expectedBefore: previewAlpha.before,
        partyId: partyB.id,
        previewToken: previewAlpha.previewToken,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Now archive Alpha -> Beta (£100 balance) becomes sole active director.
    // Confirming with Alpha's previewed partyId MUST reject with conflict (never debit Beta!).
    await parties.updateParty(ownerA, co.id, partyA.id, { archived: true });

    // UI helper with includeArchived: true MUST NOT default ownerA to Beta either (H3)!
    const allWithArchived = await parties.listParties(ownerA, co.id, { includeArchived: true });
    expect(defaultCounterpartyForActor(allWithArchived, ownerA)).toBeNull();

    await expect(
      loans.recordDirectorLoanRepayment(bookkeeper, co.id, {
        transactionId: repSwitch.id,
        evidenceHash: repSwitch.evidenceHash,
        expectedBefore: previewAlpha.before,
        partyId: previewAlpha.partyId,
        previewToken: previewAlpha.previewToken,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Owner A (whose linked party is archived!) omitting partyId MUST reject instead of writing to Beta!
    await expect(
      openingBalances.saveOpeningBalance(ownerA, co.id, {
        accountKind: "director-loan",
        currency: "GBP",
        amount: "50.00",
        asOfDate: "2026-03-31",
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      personal.recordPersonalExpense(ownerA, co.id, {
        approvalId: randomUUID(),
        supplier: "Blocked After Archive",
        date: "2026-04-06",
        amount: { currency: "GBP", minorUnits: "500" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Should not redirect to Beta",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Restore Alpha for stale-reversal and eligibility tests
    await parties.updateParty(ownerA, co.id, partyA.id, { archived: false });

    // 1b) Party kind eligibility parity (M2): employee / other parties rejected on both explicit and linked resolution!
    const empUser = await seedUser(db, "Staff Employee", "adv-emp");
    await addMember(db, co.id, empUser, "bookkeeper");
    const employeeParty = await parties.createParty(ownerA, co.id, {
      kind: "employee",
      displayName: "Staff Employee",
      linkedUserId: empUser,
    });
    const otherParty = await parties.createParty(ownerA, co.id, {
      kind: "other",
      displayName: "External Advisor",
      linkedUserId: null,
    });
    expect(
      defaultCounterpartyForActor(
        await parties.listParties(empUser, co.id, { includeArchived: true }),
        empUser,
      ),
    ).toBeNull();
    await expect(
      personal.recordPersonalExpense(empUser, co.id, {
        approvalId: randomUUID(),
        supplier: "Employee Blocked",
        date: "2026-04-06",
        amount: { currency: "GBP", minorUnits: "500" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Linked employee without explicit director",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      personal.recordPersonalExpense(ownerA, co.id, {
        approvalId: randomUUID(),
        partyId: employeeParty.id,
        supplier: "Employee Explicit Blocked",
        date: "2026-04-06",
        amount: { currency: "GBP", minorUnits: "500" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Explicit employee rejected",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      loans.previewDirectorLoanRepayment(ownerA, co.id, {
        transactionId: repSwitch.id,
        evidenceHash: repSwitch.evidenceHash,
        partyId: otherParty.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // 2) Stale reversal guard & mandatory recordId (H2 / M1):
    //    Missing/blank recordId rejected; stale reversal retry with recordId leaves replacement active!
    const repStaleTx = tx("cg-rep-stale");
    const r1Preview = await loans.previewDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: repStaleTx.id,
      evidenceHash: repStaleTx.evidenceHash,
      partyId: partyB.id,
    });
    await loans.recordDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: repStaleTx.id,
      evidenceHash: repStaleTx.evidenceHash,
      expectedBefore: r1Preview.before,
      partyId: r1Preview.partyId,
      previewToken: r1Preview.previewToken,
    });
    const txWithR1 = must(
      (await statements.listTransactions(bookkeeper, co.id)).find((r) => r.id === repStaleTx.id),
      "tx with R1",
    );
    const r1Id = must(txWithR1.directorLoanRepaymentId ?? undefined, "R1 recordId");

    // Blank recordId rejected at runtime
    await expect(
      loans.reverseDirectorLoanRepayment(bookkeeper, co.id, {
        transactionId: repStaleTx.id,
        evidenceHash: repStaleTx.evidenceHash,
        recordId: "   ",
        reason: "Missing ID",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      loans.reverseDirectorLoanAdvance(ownerA, co.id, {
        transactionId: tx("cg-adv-a").id,
        evidenceHash: tx("cg-adv-a").evidenceHash,
        recordId: "",
        reason: "Missing ID",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await loans.reverseDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: repStaleTx.id,
      evidenceHash: repStaleTx.evidenceHash,
      recordId: r1Id,
      reason: "Wrong director",
    });

    // Reclassify as R2 for Alpha
    const r2Preview = await loans.previewDirectorLoanRepayment(ownerA, co.id, {
      transactionId: repStaleTx.id,
      evidenceHash: repStaleTx.evidenceHash,
      partyId: partyA.id,
    });
    await loans.recordDirectorLoanRepayment(ownerA, co.id, {
      transactionId: repStaleTx.id,
      evidenceHash: repStaleTx.evidenceHash,
      expectedBefore: r2Preview.before,
      partyId: r2Preview.partyId,
      previewToken: r2Preview.previewToken,
    });
    const txWithR2 = must(
      (await statements.listTransactions(ownerA, co.id)).find((r) => r.id === repStaleTx.id),
      "tx with R2",
    );
    const r2Id = must(txWithR2.directorLoanRepaymentId ?? undefined, "R2 recordId");
    expect(r2Id).not.toBe(r1Id);

    // Identical retry of R1 reversal is idempotent and leaves R2 active!
    await loans.reverseDirectorLoanRepayment(bookkeeper, co.id, {
      transactionId: repStaleTx.id,
      evidenceHash: repStaleTx.evidenceHash,
      recordId: r1Id,
      reason: "Wrong director",
    });
    // Conflicting stale reversal for R1 rejects and leaves R2 active!
    await expect(
      loans.reverseDirectorLoanRepayment(bookkeeper, co.id, {
        transactionId: repStaleTx.id,
        evidenceHash: repStaleTx.evidenceHash,
        recordId: r1Id,
        reason: "Different stale reason",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const activeRepayment = await db.query<{ id: string; party_id: string }>(
      "SELECT id, party_id FROM active_director_loan_repayment WHERE company_id = $1 AND transaction_id = $2",
      [co.id, repStaleTx.id],
    );
    expect(activeRepayment.rows).toEqual([{ id: r2Id, party_id: partyA.id }]);

    // Also test stale advance reversal retry after reclassification leaves replacement advance active
    const advB = tx("cg-adv-b");
    const advB1Id = must(
      (await statements.listTransactions(ownerA, co.id)).find((r) => r.id === advB.id)
        ?.directorLoanId ?? undefined,
      "adv B1 id",
    );
    await loans.reverseDirectorLoanAdvance(ownerA, co.id, {
      transactionId: advB.id,
      evidenceHash: advB.evidenceHash,
      recordId: advB1Id,
      reason: "Reassign to Alpha",
    });
    await loans.recordDirectorLoan(ownerA, co.id, {
      transactionId: advB.id,
      evidenceHash: advB.evidenceHash,
      approvalId: randomUUID(),
      partyId: partyA.id,
    });
    const advB2Id = must(
      (await statements.listTransactions(ownerA, co.id)).find((r) => r.id === advB.id)
        ?.directorLoanId ?? undefined,
      "adv B2 id",
    );
    // Retrying reversal of advB1Id MUST NOT reverse advB2Id!
    await loans.reverseDirectorLoanAdvance(ownerA, co.id, {
      transactionId: advB.id,
      evidenceHash: advB.evidenceHash,
      recordId: advB1Id,
      reason: "Reassign to Alpha",
    });
    const activeAdv = await db.query<{ id: string; party_id: string }>(
      "SELECT id, party_id FROM active_director_loan_advance WHERE company_id = $1 AND transaction_id = $2",
      [co.id, advB.id],
    );
    expect(activeAdv.rows).toEqual([{ id: advB2Id, party_id: partyA.id }]);
    // Restore an advance for Beta (NULL lender_user_id) for the nullable immutability test below
    await loans.reverseDirectorLoanAdvance(ownerA, co.id, {
      transactionId: advB.id,
      evidenceHash: advB.evidenceHash,
      recordId: advB2Id,
      reason: "Restore Beta",
    });
    await loans.recordDirectorLoan(ownerA, co.id, {
      transactionId: advB.id,
      evidenceHash: advB.evidenceHash,
      approvalId: randomUUID(),
      partyId: partyB.id,
    });

    // 3) Opening balance contract (L2), optimistic revision concurrency (M3) & signed bigint extremes (L1):
    const minExtreme = await openingBalances.saveOpeningBalance(ownerA, co.id, {
      accountKind: "director-loan",
      partyId: partyB.id,
      asOfDate: "2026-03-31",
      currency: "EUR",
      amount: "-92233720368547758.08",
      operationId: randomUUID(),
    });
    expect(minExtreme).toMatchObject({
      accountKind: "director-loan",
      partyId: partyB.id,
      payerUserId: null,
      revision: 1,
      amount: { currency: "EUR", minorUnits: "-9223372036854775808" },
    });
    const maxExtreme = await openingBalances.saveOpeningBalance(ownerA, co.id, {
      accountKind: "director-loan",
      partyId: partyA.id,
      asOfDate: "2026-03-31",
      currency: "USD",
      amount: "92233720368547758.07",
      operationId: randomUUID(),
    });
    expect(maxExtreme).toMatchObject({
      accountKind: "director-loan",
      partyId: partyA.id,
      payerUserId: ownerA,
      revision: 1,
      amount: { currency: "USD", minorUnits: "9223372036854775807" },
    });
    const report = await loans.loadDirectorLoanReport(ownerA, co.id, "2026-04-30");
    expect(report.totals.find((t) => t.owed.currency === "EUR")?.overpaid?.minorUnits).toBe(
      "9223372036854775808",
    );
    expect(report.totals.find((t) => t.owed.currency === "USD")?.owed.minorUnits).toBe(
      "9223372036854775807",
    );

    // Relinking partyB to bookkeeper and re-saving with expectedId + expectedRevision increments revision and updates payer_user_id
    await parties.updateParty(ownerA, co.id, partyB.id, { linkedUserId: bookkeeper });
    const relinkOpId = randomUUID();
    const relinked = await openingBalances.saveOpeningBalance(ownerA, co.id, {
      accountKind: "director-loan",
      partyId: partyB.id,
      asOfDate: "2026-03-31",
      currency: "EUR",
      amount: "-100.00",
      expectedId: minExtreme.id,
      expectedRevision: minExtreme.revision,
      operationId: relinkOpId,
    });
    expect(relinked.accountKind === "director-loan" && relinked.payerUserId).toBe(bookkeeper);
    expect(relinked.revision).toBe(2);

    // Identical retry of the successful update using the same operationId succeeds idempotently (L3)!
    const relinkRetry = await openingBalances.saveOpeningBalance(ownerA, co.id, {
      accountKind: "director-loan",
      partyId: partyB.id,
      asOfDate: "2026-03-31",
      currency: "EUR",
      amount: "-100.00",
      expectedId: minExtreme.id,
      expectedRevision: minExtreme.revision,
      operationId: relinkOpId,
    });
    expect(relinkRetry).toEqual(relinked);

    // Stale overwrite AND stale delete using old revision 1 MUST reject with conflict (M3)!
    await expect(
      openingBalances.saveOpeningBalance(ownerA, co.id, {
        accountKind: "director-loan",
        partyId: partyB.id,
        asOfDate: "2026-03-31",
        currency: "EUR",
        amount: "-50.00",
        expectedId: minExtreme.id,
        expectedRevision: 1,
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      openingBalances.deleteOpeningBalance(ownerA, co.id, relinked.id, 1),
    ).rejects.toMatchObject({ code: "conflict" });
    // Concurrent updates against revision 2: exactly one succeeds and the loser gets conflict!
    const obRace = await Promise.allSettled([
      openingBalances.saveOpeningBalance(ownerA, co.id, {
        accountKind: "director-loan",
        partyId: partyB.id,
        asOfDate: "2026-03-31",
        currency: "EUR",
        amount: "-200.00",
        expectedId: relinked.id,
        expectedRevision: 2,
        operationId: randomUUID(),
      }),
      openingBalances.deleteOpeningBalance(ownerA, co.id, relinked.id, 2),
    ]);
    expect(obRace.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(obRace.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });

    // 4) Nullable identity immutability triggers reject BOTH directions (NULL -> non-NULL & non-NULL -> NULL):
    await expect(
      db.query(
        "UPDATE director_loan_advance SET lender_user_id = $1 WHERE company_id = $2 AND transaction_id = $3 AND active",
        [ownerA, co.id, tx("cg-adv-b").id],
      ),
    ).rejects.toThrow(/deactivated by reversal/i);
    await expect(
      db.query(
        "UPDATE director_loan_advance SET lender_user_id = NULL WHERE company_id = $1 AND transaction_id = $2 AND active",
        [co.id, tx("cg-adv-a").id],
      ),
    ).rejects.toThrow(/deactivated by reversal/i);
  });

  it("blocks mid-OAuth demotion both before token exchange and during commit (revoking the remote session)", async () => {
    const owner = await seedUser(db, "OAuth Owner", "oauth-owner");
    const companies = companyStore(db);
    const co = await companies.createCompany(owner, "OAuth Guard Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });

    const capturedStates: string[] = [];
    const completeAuthSpy = vi.fn();
    const revokeSessionSpy = vi.fn().mockResolvedValue(undefined);
    const oauthConnector: OAuthBankTransactionConnector = {
      descriptor: {
        id: "enable-banking",
        name: "Mock Enable Banking",
        authKind: "oauth",
        dataKind: "bank-transactions",
        available: true,
        setupHint: "",
        docsUrl: "",
      },
      authKind: "oauth",
      dataKind: "bank-transactions",
      statementProvider: "enable-banking",
      listInstitutions: vi.fn().mockResolvedValue([]),
      startAuthorization: vi.fn().mockImplementation(async (input) => {
        capturedStates.push(input.state);
        return { authUrl: `https://bank.test/auth?state=${input.state}`, state: input.state };
      }),
      completeAuthorization: completeAuthSpy,
      revokeSession: revokeSessionSpy,
      syncAccount: vi.fn().mockResolvedValue({ transactions: [] }),
    };

    const bankSync = bankSyncStore(db, {
      registry: { "enable-banking": oauthConnector },
      encryptionSecret: TEST_ENCRYPTION_SECRET,
      appBaseUrl: "https://ambial.example.test",
    });

    // Case A: Owner demoted to bookkeeper BEFORE callback arrives -> rejected at claim, ZERO token exchange
    await bankSync.startOAuthConnection(owner, co.id, {
      connectorId: "enable-banking",
      institutionId: "Starling",
      countryCode: "GB",
    });
    const stateA = must(capturedStates.at(-1), "OAuth state A");
    await db.query(
      "UPDATE company_member SET role = 'bookkeeper' WHERE company_id = $1 AND user_id = $2",
      [co.id, owner],
    );
    await expect(
      bankSync.completeOAuthCallback(owner, "enable-banking", { code: "code-a", state: stateA }),
    ).rejects.toMatchObject({ reason: "insufficient_permission", companyId: co.id });
    expect(completeAuthSpy).not.toHaveBeenCalled();

    // Restore owner for Case B
    await db.query(
      "UPDATE company_member SET role = 'owner' WHERE company_id = $1 AND user_id = $2",
      [co.id, owner],
    );

    // Case B: Owner passes claim, then is demoted DURING completeAuthorization outbound HTTP call
    //         -> commit write() rejects AND revokes the newly obtained remote OAuth session!
    await bankSync.startOAuthConnection(owner, co.id, {
      connectorId: "enable-banking",
      institutionId: "Starling",
      countryCode: "GB",
    });
    const stateB = must(capturedStates.at(-1), "OAuth state B");
    completeAuthSpy.mockImplementationOnce(async () => {
      // Simulate concurrent demotion while talking to the bank API
      await db.query(
        "UPDATE company_member SET role = 'bookkeeper' WHERE company_id = $1 AND user_id = $2",
        [co.id, owner],
      );
      return {
        displayName: "Starling Bank",
        principalId: "eb-principal-1",
        accounts: [
          {
            externalAccountId: "eb-acc-1",
            accountName: "Starling GBP",
            currency: "GBP" as const,
          },
        ],
        credentials: { sessionId: "remote-session-to-revoke" },
        consentExpiresAt: "2026-07-15T00:00:00Z",
      };
    });

    await expect(
      bankSync.completeOAuthCallback(owner, "enable-banking", { code: "code-b", state: stateB }),
    ).rejects.toMatchObject({ reason: "insufficient_permission", companyId: co.id });

    expect(revokeSessionSpy).toHaveBeenCalledTimes(1);
    expect(revokeSessionSpy.mock.calls[0]?.[0]).toEqual({
      sessionId: "remote-session-to-revoke",
    });
    const persisted = await db.query("SELECT id FROM bank_connection WHERE company_id = $1", [
      co.id,
    ]);
    expect(persisted.rowCount).toBe(0);
  });

  it("migrates pre-0040 data cleanly, backfills company_party and recorded_by, and enforces new triggers and role constraints", async () => {
    const upgradeSchema = `upgrade_0040_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${upgradeSchema}`);
    const upDb = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${upgradeSchema}`,
    });

    try {
      // Apply migrations 0001..0039 only
      await upDb.query(
        "CREATE TABLE ambial_migration(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      );
      const directory = new URL("../migrations/", import.meta.url);
      const files = (await readdir(directory))
        .filter((f) => f.endsWith(".sql") && f < "0040")
        .sort();
      for (const file of files) {
        const sql = await readFile(new URL(file, directory), "utf8");
        await upDb.query(sql);
        await upDb.query("INSERT INTO ambial_migration(name, checksum) VALUES ($1, $2)", [
          file,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }

      // Seed pre-0040 company, users, and legacy director-loan / personal-expense / opening-balance rows
      const u1 = await seedUser(upDb, "Legacy Founder", "up-u1");
      const u2 = await seedUser(upDb, "Legacy Co-Director", "up-u2");
      const u3 = await seedUser(upDb, "Future Bookkeeper", "up-u3");
      const coId = randomUUID();
      await upDb.query(
        `INSERT INTO company (id, name, country_code, business_type)
         VALUES ($1, 'Legacy Upgrade Ltd', 'GB', 'uk-ltd')`,
        [coId],
      );
      await upDb.query(
        "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
        [coId, u1],
      );
      await upDb.query(
        `INSERT INTO company_expense_category (company_id, id, name, description, group_key, position)
         VALUES ($1, 'travel', 'Travel', 'Travel', 'travel', 0)`,
        [coId],
      );
      const txAdvId = randomUUID();
      const txRepId = randomUUID();
      await upDb.query(
        `INSERT INTO statement_transaction (
           id, company_id, provider, account, currency, source_id, completed_date,
           row_number, evidence, evidence_hash, source_file_hash, imported_by
         ) VALUES
           ($1,$3,'revolut','Main GBP','GBP','src-adv','2026-04-01',1,'{}'::jsonb,'h-adv','fh-1',$4),
           ($2,$3,'revolut','Main GBP','GBP','src-rep','2026-04-02',2,'{}'::jsonb,'h-rep','fh-1',$4)`,
        [txAdvId, txRepId, coId, u1],
      );
      await upDb.query(
        `INSERT INTO director_loan_advance (
           company_id, transaction_id, evidence_hash, currency, minor_units, lender_user_id, approved_by
         ) VALUES ($1,$2,'h-adv','GBP',10000,$3,$4)`,
        [coId, txAdvId, u2, u1],
      );
      await upDb.query(
        `INSERT INTO director_loan_repayment (
           company_id, transaction_id, evidence_hash, currency, minor_units, expected_before_minor_units, lender_user_id, approved_by
         ) VALUES ($1,$2,'h-rep','GBP',4000,10000,$3,$4)`,
        [coId, txRepId, u2, u1],
      );
      const peId = randomUUID();
      await upDb.query(
        `INSERT INTO personal_expense (
           id, company_id, paid_by, approval_id, approval_hash, supplier, expense_date,
           currency, minor_units, category, purpose
         ) VALUES ($1,$2,$3,$4,'ph','Legacy Supplier','2026-04-01','GBP',2500,'travel','Trip')`,
        [peId, coId, u1, randomUUID()],
      );
      const obId = randomUUID();
      await upDb.query(
        `INSERT INTO company_opening_balance (
           id, company_id, account_kind, payer_user_id, as_of_date, currency, minor_units, recorded_by
         ) VALUES ($1,$2,'director-loan',$3,'2026-03-31','GBP',5000,$4)`,
        [obId, coId, u2, u1],
      );

      // Run forward migration 0040+
      await migrate(upDb);

      // Verify parties auto-seeded for both u1 and u2
      const partyRows = await upDb.query<{
        id: string;
        kind: string;
        display_name: string;
        linked_user_id: string | null;
      }>(
        "SELECT id, kind, display_name, linked_user_id FROM company_party WHERE company_id = $1 ORDER BY display_name",
        [coId],
      );
      expect(partyRows.rows).toHaveLength(2);
      const p1 = must(
        partyRows.rows.find((r) => r.linked_user_id === u1),
        "party p1",
      );
      const p2 = must(
        partyRows.rows.find((r) => r.linked_user_id === u2),
        "party p2",
      );
      expect(p1).toMatchObject({ kind: "director", display_name: "Legacy Founder" });
      expect(p2).toMatchObject({ kind: "director", display_name: "Legacy Co-Director" });

      // Verify party_id & recorded_by backfilled across all 4 tables
      const adv = await upDb.query<{ party_id: string }>(
        "SELECT party_id FROM director_loan_advance WHERE company_id = $1 AND transaction_id = $2",
        [coId, txAdvId],
      );
      expect(adv.rows[0]?.party_id).toBe(p2.id);

      const rep = await upDb.query<{ party_id: string }>(
        "SELECT party_id FROM director_loan_repayment WHERE company_id = $1 AND transaction_id = $2",
        [coId, txRepId],
      );
      expect(rep.rows[0]?.party_id).toBe(p2.id);

      const pe = await upDb.query<{ party_id: string; recorded_by: string }>(
        "SELECT party_id, recorded_by FROM personal_expense WHERE id = $1",
        [peId],
      );
      expect(pe.rows[0]).toEqual({ party_id: p1.id, recorded_by: u1 });

      const ob = await upDb.query<{ party_id: string }>(
        "SELECT party_id FROM company_opening_balance WHERE id = $1",
        [obId],
      );
      expect(ob.rows[0]?.party_id).toBe(p2.id);

      // Verify immutability triggers reject party_id / lender_user_id / recorded_by mutation
      await expect(
        upDb.query(
          "UPDATE director_loan_advance SET party_id = $1 WHERE company_id = $2 AND transaction_id = $3",
          [p1.id, coId, txAdvId],
        ),
      ).rejects.toThrow(/deactivated by reversal/i);
      await expect(
        upDb.query(
          "UPDATE director_loan_advance SET lender_user_id = NULL WHERE company_id = $1 AND transaction_id = $2",
          [coId, txAdvId],
        ),
      ).rejects.toThrow(/deactivated by reversal/i);
      await expect(
        upDb.query(
          "UPDATE director_loan_repayment SET party_id = $1 WHERE company_id = $2 AND transaction_id = $3",
          [p1.id, coId, txRepId],
        ),
      ).rejects.toThrow(/deactivated by reversal/i);
      await expect(
        upDb.query("UPDATE personal_expense SET party_id = $1 WHERE id = $2", [p2.id, peId]),
      ).rejects.toThrow(/immutable/i);
      await expect(
        upDb.query("UPDATE personal_expense SET recorded_by = $1 WHERE id = $2", [u2, peId]),
      ).rejects.toThrow(/immutable/i);

      // Verify widened company_member role constraint accepts all 4 canonical roles and rejects unknown ones
      await upDb.query(
        "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'bookkeeper')",
        [coId, u3],
      );
      await upDb.query(
        "UPDATE company_member SET role = 'accountant' WHERE company_id = $1 AND user_id = $2",
        [coId, u3],
      );
      await upDb.query(
        "UPDATE company_member SET role = 'viewer' WHERE company_id = $1 AND user_id = $2",
        [coId, u3],
      );
      await expect(
        upDb.query(
          "UPDATE company_member SET role = 'admin' WHERE company_id = $1 AND user_id = $2",
          [coId, u3],
        ),
      ).rejects.toMatchObject({ constraint: "company_member_role_check" });

      // Verify migrated legacy active advance (approval_id IS NULL): once acknowledged under
      // approval A and reversed, replaying approval A MUST reject and NEVER recreate the advance (H1).
      const upLoans = directorLoanStore(upDb);
      const legacyEvidence = JSON.stringify({
        rowNumber: 1,
        account: "Main GBP",
        transactionId: "src-adv",
        type: "TOPUP",
        completedDate: "2026-04-01",
        description: "Legacy advance",
        reference: "",
        amount: { currency: "GBP", minorUnits: "10000" },
        paymentAmount: { currency: "GBP", minorUnits: "10000" },
        originalAmount: { currency: "GBP", minorUnits: "10000" },
        fee: { currency: "GBP", minorUnits: "0" },
        balance: { currency: "GBP", minorUnits: "10000" },
        exchangeRate: null,
      });
      await upDb.query(
        "UPDATE statement_transaction SET evidence = $3::jsonb WHERE company_id = $1 AND id = $2",
        [coId, txAdvId, legacyEvidence],
      );
      const migratedAdvId = must(
        (
          await upDb.query<{ id: string }>(
            "SELECT id FROM active_director_loan_advance WHERE company_id = $1 AND transaction_id = $2",
            [coId, txAdvId],
          )
        ).rows[0]?.id,
        "migrated advance id",
      );
      const migratedRepId = must(
        (
          await upDb.query<{ id: string }>(
            "SELECT id FROM active_director_loan_repayment WHERE company_id = $1 AND transaction_id = $2",
            [coId, txRepId],
          )
        ).rows[0]?.id,
        "migrated repayment id",
      );
      const legacyApprovalA = randomUUID();
      await upLoans.recordDirectorLoan(u1, coId, {
        transactionId: txAdvId,
        evidenceHash: "h-adv",
        approvalId: legacyApprovalA,
        partyId: p2.id,
      });
      await upLoans.reverseDirectorLoanRepayment(u1, coId, {
        transactionId: txRepId,
        evidenceHash: "h-rep",
        recordId: migratedRepId,
        reason: "Reverse legacy repayment first",
      });
      await upLoans.reverseDirectorLoanAdvance(u1, coId, {
        transactionId: txAdvId,
        evidenceHash: "h-adv",
        recordId: migratedAdvId,
        reason: "Reverse legacy advance",
      });
      await expect(
        upLoans.recordDirectorLoan(u1, coId, {
          transactionId: txAdvId,
          evidenceHash: "h-adv",
          approvalId: legacyApprovalA,
          partyId: p2.id,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      const activeAfterMigratedReplay = await upDb.query(
        "SELECT 1 FROM active_director_loan_advance WHERE company_id = $1 AND transaction_id = $2",
        [coId, txAdvId],
      );
      expect(activeAfterMigratedReplay.rowCount).toBe(0);

      // Verify company_opening_balance CHECK constraint enforces party_id presence/absence per account_kind
      await expect(
        upDb.query(
          `INSERT INTO company_opening_balance (
             id, company_id, account_kind, party_id, as_of_date, currency, minor_units, recorded_by
           ) VALUES ($1,$2,'director-loan',NULL,'2026-03-31','EUR',1000,$3)`,
          [randomUUID(), coId, u1],
        ),
      ).rejects.toMatchObject({ constraint: "company_opening_balance_account_fields_check" });
      await expect(
        upDb.query(
          `INSERT INTO company_opening_balance (
             id, company_id, account_kind, provider, account, party_id, as_of_date, currency, minor_units, recorded_by
           ) VALUES ($1,$2,'wallet','revolut','Main GBP',$3,'2026-03-31','GBP',1000,$4)`,
          [randomUUID(), coId, p1.id, u1],
        ),
      ).rejects.toMatchObject({ constraint: "company_opening_balance_account_fields_check" });
    } finally {
      await upDb.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${upgradeSchema} CASCADE`);
    }
  });

  it("prevents batch counterparty cache collisions between omitted and invalid explicit partyId", async () => {
    const owner = await seedUser(db, "Hardening Cache Owner", "hardening-cache-owner");
    const companies = companyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);

    const co = await companies.createCompany(owner, "Hardening Cache Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });

    const csv = makeRevolutCsv([
      {
        date: "2026-05-02",
        id: "hd-adv-2",
        type: "TOPUP",
        desc: "Advance 2",
        amount: "50.00",
        balance: "150.00",
      },
      {
        date: "2026-05-03",
        id: "hd-adv-3",
        type: "TOPUP",
        desc: "Advance 3",
        amount: "60.00",
        balance: "210.00",
      },
    ]);
    const prev = await statements.preview(owner, co.id, csv);
    await statements.confirm(owner, co.id, csv, prev.fileHash);
    const txs = await statements.listTransactions(owner, co.id);
    const tx = (src: string) =>
      must(
        txs.find((r) => r.transactionId === src),
        src,
      );

    // Batch counterparty cache collision: explicitly sort by DB transaction ID so
    // the omitted-party item ALWAYS runs before the invalid explicit "__default__" item!
    const adv2 = tx("hd-adv-2");
    const adv3 = tx("hd-adv-3");
    const [firstById, secondById] = [adv2, adv3].sort((a, b) => a.id.localeCompare(b.id));
    if (!firstById || !secondById) throw new Error("Expected sorted batch fixtures");
    await expect(
      loans.recordDirectorLoans(owner, co.id, [
        {
          transactionId: firstById.id,
          evidenceHash: firstById.evidenceHash,
          approvalId: randomUUID(),
        },
        {
          transactionId: secondById.id,
          evidenceHash: secondById.evidenceHash,
          approvalId: randomUUID(),
          partyId: "__default__",
        },
      ]),
    ).rejects.toMatchObject({ code: "validation" });
    const collidedCount = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM director_loan_advance WHERE company_id = $1 AND transaction_id = ANY($2::text[])",
      [co.id, [adv2.id, adv3.id]],
    );
    expect(collidedCount.rows[0]?.count).toBe(0);
  });

  it("blocks replay of reversed single and bulk director-loan advances while allowing fresh approvals", async () => {
    const owner = await seedUser(db, "Hardening Loan Replay Owner", "hardening-loan-replay");
    const companies = companyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const co = await companies.createCompany(owner, "Hardening Loan Replay Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const csv = makeRevolutCsv([
      {
        date: "2026-05-01",
        id: "hd-adv-1",
        type: "TOPUP",
        desc: "Advance 1",
        amount: "100.00",
        balance: "100.00",
      },
      {
        date: "2026-05-02",
        id: "hd-adv-2",
        type: "TOPUP",
        desc: "Advance 2",
        amount: "50.00",
        balance: "150.00",
      },
      {
        date: "2026-05-03",
        id: "hd-adv-3",
        type: "TOPUP",
        desc: "Advance 3",
        amount: "60.00",
        balance: "210.00",
      },
    ]);
    const prev = await statements.preview(owner, co.id, csv);
    await statements.confirm(owner, co.id, csv, prev.fileHash);
    const txs = await statements.listTransactions(owner, co.id);
    const tx = (src: string) =>
      must(
        txs.find((r) => r.transactionId === src),
        src,
      );
    const adv1 = tx("hd-adv-1");
    const adv2 = tx("hd-adv-2");
    const adv3 = tx("hd-adv-3");

    const singleApprovalId = randomUUID();
    await loans.recordDirectorLoan(owner, co.id, {
      transactionId: adv1.id,
      evidenceHash: adv1.evidenceHash,
      approvalId: singleApprovalId,
    });
    const adv1RecordId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === adv1.id)
        ?.directorLoanId ?? undefined,
      "adv1 recordId",
    );
    await loans.reverseDirectorLoanAdvance(owner, co.id, {
      transactionId: adv1.id,
      evidenceHash: adv1.evidenceHash,
      recordId: adv1RecordId,
      reason: "Accidental click",
    });
    // Stale retry of original approvalId MUST NOT recreate the loan!
    await expect(
      loans.recordDirectorLoan(owner, co.id, {
        transactionId: adv1.id,
        evidenceHash: adv1.evidenceHash,
        approvalId: singleApprovalId,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    // Deliberate new approval with a fresh approvalId succeeds cleanly!
    await loans.recordDirectorLoan(owner, co.id, {
      transactionId: adv1.id,
      evidenceHash: adv1.evidenceHash,
      approvalId: randomUUID(),
    });

    // Bulk advance replay after one item is reversed MUST reject atomically!
    const batchApprovalId = randomUUID();
    const batchItems = [
      { transactionId: adv2.id, evidenceHash: adv2.evidenceHash, approvalId: batchApprovalId },
      { transactionId: adv3.id, evidenceHash: adv3.evidenceHash, approvalId: batchApprovalId },
    ];
    await loans.recordDirectorLoans(owner, co.id, batchItems);
    const adv2RecordId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === adv2.id)
        ?.directorLoanId ?? undefined,
      "adv2 recordId",
    );
    await loans.reverseDirectorLoanAdvance(owner, co.id, {
      transactionId: adv2.id,
      evidenceHash: adv2.evidenceHash,
      recordId: adv2RecordId,
      reason: "Wrongly included in batch",
    });
    await expect(loans.recordDirectorLoans(owner, co.id, batchItems)).rejects.toMatchObject({
      code: "conflict",
    });
    const adv2ActiveAfterReplay = await db.query(
      "SELECT 1 FROM active_director_loan_advance WHERE company_id = $1 AND transaction_id = $2",
      [co.id, adv2.id],
    );
    expect(adv2ActiveAfterReplay.rowCount).toBe(0);
  });

  it("enforces production AMBIAL_SECRET preview signing and blocks replay of reversed director-loan repayments", async () => {
    const owner = await seedUser(db, "Hardening Preview Owner", "hardening-preview-owner");
    const companies = companyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const co = await companies.createCompany(owner, "Hardening Preview Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const csv = makeRevolutCsv([
      {
        date: "2026-05-01",
        id: "hd-prev-adv-1",
        type: "TOPUP",
        desc: "Advance 1",
        amount: "100.00",
        balance: "100.00",
      },
      {
        date: "2026-05-04",
        id: "hd-rep-1",
        type: "TRANSFER",
        desc: "Repayment 1",
        amount: "-40.00",
        balance: "60.00",
      },
    ]);
    const prev = await statements.preview(owner, co.id, csv);
    await statements.confirm(owner, co.id, csv, prev.fileHash);
    const txs = await statements.listTransactions(owner, co.id);
    const adv = must(
      txs.find((r) => r.transactionId === "hd-prev-adv-1"),
      "hd-prev-adv-1",
    );
    await loans.recordDirectorLoan(owner, co.id, {
      transactionId: adv.id,
      evidenceHash: adv.evidenceHash,
      approvalId: randomUUID(),
    });
    const rep1 = must(
      txs.find((r) => r.transactionId === "hd-rep-1"),
      "hd-rep-1",
    );
    const env = process.env as Record<string, string | undefined>;
    const savedNodeEnv = env.NODE_ENV;
    const savedAmbialSecret = env.AMBIAL_SECRET;
    try {
      env.NODE_ENV = "production";
      delete env.AMBIAL_SECRET;
      await expect(
        loans.previewDirectorLoanRepayment(owner, co.id, {
          transactionId: rep1.id,
          evidenceHash: rep1.evidenceHash,
        }),
      ).rejects.toThrow(/AMBIAL_SECRET/);

      env.AMBIAL_SECRET = "prod-ambial-secret-with-at-least-32-characters-0123456789";
      const prodPreview = await loans.previewDirectorLoanRepayment(owner, co.id, {
        transactionId: rep1.id,
        evidenceHash: rep1.evidenceHash,
      });
      await loans.recordDirectorLoanRepayment(owner, co.id, {
        transactionId: rep1.id,
        evidenceHash: rep1.evidenceHash,
        expectedBefore: prodPreview.before,
        partyId: prodPreview.partyId,
        previewToken: prodPreview.previewToken,
      });
      // Idempotent retry while active succeeds cleanly
      await loans.recordDirectorLoanRepayment(owner, co.id, {
        transactionId: rep1.id,
        evidenceHash: rep1.evidenceHash,
        expectedBefore: prodPreview.before,
        partyId: prodPreview.partyId,
        previewToken: prodPreview.previewToken,
      });
      // Reverse repayment R1 -> replaying original signed confirmation MUST reject with conflict!
      const rep1RecordId = must(
        (await statements.listTransactions(owner, co.id)).find((r) => r.id === rep1.id)
          ?.directorLoanRepaymentId ?? undefined,
        "rep1 recordId",
      );
      await loans.reverseDirectorLoanRepayment(owner, co.id, {
        transactionId: rep1.id,
        evidenceHash: rep1.evidenceHash,
        recordId: rep1RecordId,
        reason: "Reverse before replay test",
      });
      await expect(
        loans.recordDirectorLoanRepayment(owner, co.id, {
          transactionId: rep1.id,
          evidenceHash: rep1.evidenceHash,
          expectedBefore: prodPreview.before,
          partyId: prodPreview.partyId,
          previewToken: prodPreview.previewToken,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      const activeRepAfterReplay = await db.query(
        "SELECT 1 FROM active_director_loan_repayment WHERE company_id = $1 AND transaction_id = $2",
        [co.id, rep1.id],
      );
      expect(activeRepAfterReplay.rowCount).toBe(0);

      // Fresh deliberate preview after reversal succeeds with new generation token!
      const freshPreview = await loans.previewDirectorLoanRepayment(owner, co.id, {
        transactionId: rep1.id,
        evidenceHash: rep1.evidenceHash,
      });
      expect(freshPreview.previewToken).not.toBe(prodPreview.previewToken);
      await loans.recordDirectorLoanRepayment(owner, co.id, {
        transactionId: rep1.id,
        evidenceHash: rep1.evidenceHash,
        expectedBefore: freshPreview.before,
        partyId: freshPreview.partyId,
        previewToken: freshPreview.previewToken,
      });
    } finally {
      if (savedNodeEnv === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = savedNodeEnv;
      if (savedAmbialSecret === undefined) delete env.AMBIAL_SECRET;
      else env.AMBIAL_SECRET = savedAmbialSecret;
    }
  });

  it("protects replacement opening balances, preserves durable operationId across deletion, and increments snapshotVersion monotonically", async () => {
    const owner = await seedUser(db, "Hardening Opening Owner", "hardening-opening-owner");
    const companies = companyStore(db);
    const openingBalances = openingBalanceStore(db);
    const parties = partyStore(db);
    const co = await companies.createCompany(owner, "Hardening Opening Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const ownerParty = must(
      (await parties.listParties(owner, co.id)).find((p) => p.linkedUserId === owner),
      "owner party",
    );

    const initialLoad = await openingBalances.loadOpeningBalances(owner, co.id);
    expect(initialLoad.snapshotVersion).toBe(0);

    // Delete + recreate replacement opening balance MUST reject stale expectedId AND
    // identical retries of successful updates MUST succeed idempotently for BOTH wallet and director-loan!
    const walletV1 = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: "100.00",
      asOfDate: "2026-04-30",
      operationId: randomUUID(),
    });
    expect(walletV1.snapshotVersion).toBe(1);
    const delWalletV1 = await openingBalances.deleteOpeningBalance(
      owner,
      co.id,
      walletV1.id,
      walletV1.revision,
    );
    expect(delWalletV1.snapshotVersion).toBe(2);
    const walletReplacement = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: "200.00",
      asOfDate: "2026-04-30",
      operationId: randomUUID(),
    });
    expect(walletReplacement.id).not.toBe(walletV1.id);
    expect(walletReplacement.revision).toBe(1);
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: "300.00",
        asOfDate: "2026-04-30",
        expectedId: walletV1.id,
        expectedRevision: 1,
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Idempotent update retry on walletReplacement using durable operationId:
    const walletOpId = randomUUID();
    const walletUpdated = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: "250.00",
      asOfDate: "2026-04-30",
      expectedId: walletReplacement.id,
      expectedRevision: 1,
      operationId: walletOpId,
    });
    expect(walletUpdated.revision).toBe(2);
    const walletUpdatedRetry = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: "250.00",
      asOfDate: "2026-04-30",
      expectedId: walletReplacement.id,
      expectedRevision: 1,
      operationId: walletOpId,
    });
    expect(walletUpdatedRetry).toEqual(walletUpdated);
    // Different operationId at stale rev 1 still rejects with conflict!
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: "250.00",
        asOfDate: "2026-04-30",
        expectedId: walletReplacement.id,
        expectedRevision: 1,
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Same replacement-row protection for director-loan opening balance:
    const dlV1 = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: ownerParty.id,
      currency: "EUR",
      amount: "100.00",
      asOfDate: "2026-04-30",
      operationId: randomUUID(),
    });
    await openingBalances.deleteOpeningBalance(owner, co.id, dlV1.id, dlV1.revision);
    const dlReplacement = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: ownerParty.id,
      currency: "EUR",
      amount: "200.00",
      asOfDate: "2026-04-30",
      operationId: randomUUID(),
    });
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "director-loan",
        partyId: ownerParty.id,
        currency: "EUR",
        amount: "300.00",
        asOfDate: "2026-04-30",
        expectedId: dlV1.id,
        expectedRevision: 1,
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const latestOpenings = await openingBalances.loadOpeningBalances(owner, co.id);
    expect(latestOpenings.balances.find((b) => b.id === dlReplacement.id)?.amount.minorUnits).toBe(
      "20000",
    );

    // 5) Opening-balance operation identity survives deletion (M2):
    //    Create £100 with opA -> update to £150 -> delete -> retry original £100 creation with opA MUST reject!
    const walletCreateOp = randomUUID();
    const wCreated = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Secondary GBP",
      currency: "GBP",
      amount: "100.00",
      asOfDate: "2026-04-30",
      operationId: walletCreateOp,
    });
    const wUpdated = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Secondary GBP",
      currency: "GBP",
      amount: "150.00",
      asOfDate: "2026-04-30",
      expectedId: wCreated.id,
      expectedRevision: wCreated.revision,
      operationId: randomUUID(),
    });
    await openingBalances.deleteOpeningBalance(owner, co.id, wUpdated.id, wUpdated.revision);
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Secondary GBP",
        currency: "GBP",
        amount: "100.00",
        asOfDate: "2026-04-30",
        operationId: walletCreateOp,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const secondaryWalletsAfterReplay = (
      await openingBalances.loadOpeningBalances(owner, co.id)
    ).balances.filter((b) => b.accountKind === "wallet" && b.account === "Secondary GBP");
    expect(secondaryWalletsAfterReplay).toEqual([]);

    const dlCreateOp = randomUUID();
    const dCreated = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: ownerParty.id,
      currency: "USD",
      amount: "100.00",
      asOfDate: "2026-04-30",
      operationId: dlCreateOp,
    });
    const dUpdated = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: ownerParty.id,
      currency: "USD",
      amount: "150.00",
      asOfDate: "2026-04-30",
      expectedId: dCreated.id,
      expectedRevision: dCreated.revision,
      operationId: randomUUID(),
    });
    await openingBalances.deleteOpeningBalance(owner, co.id, dUpdated.id, dUpdated.revision);
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "director-loan",
        partyId: ownerParty.id,
        currency: "USD",
        amount: "100.00",
        asOfDate: "2026-04-30",
        operationId: dlCreateOp,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const usdLoansAfterReplay = (
      await openingBalances.loadOpeningBalances(owner, co.id)
    ).balances.filter((b) => b.accountKind === "director-loan" && b.currency === "USD");
    expect(usdLoansAfterReplay).toEqual([]);
  });

  it("serialises concurrent approvalId reuse across disjoint loan advances on the approval primary key", async () => {
    const owner = await seedUser(db, "Hardening Owner 2", "hardening-owner-2");
    const companies = companyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const co = await companies.createCompany(owner, "Hardening Concurrency Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });

    const csv2 = makeRevolutCsv([
      {
        date: "2026-05-10",
        id: "hd-disjoint-1",
        type: "TOPUP",
        desc: "Disjoint 1",
        amount: "30.00",
        balance: "200.00",
      },
      {
        date: "2026-05-11",
        id: "hd-disjoint-2",
        type: "TOPUP",
        desc: "Disjoint 2",
        amount: "35.00",
        balance: "235.00",
      },
    ]);
    const prev2 = await statements.preview(owner, co.id, csv2);
    await statements.confirm(owner, co.id, csv2, prev2.fileHash);
    const txs2 = await statements.listTransactions(owner, co.id);
    const tx2 = (src: string) =>
      must(
        txs2.find((r) => r.transactionId === src),
        src,
      );

    // Forced overlapping concurrency for one approvalId reused across two disjoint advances (L3):
    // Lock d1's statement_transaction row in a dedicated client so p1 claims the approval PK first
    // and then blocks on statement_transaction, forcing p2 to block directly on p1's uncommitted PK.
    const sharedApprovalId = randomUUID();
    const d1 = tx2("hd-disjoint-1");
    const d2 = tx2("hd-disjoint-2");
    const settle = <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> =>
      promise.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason }),
      );
    const lockClient = await db.connect();
    let disjointOutcomes: PromiseSettledResult<void>[];
    let p1Pid = 0;
    let p2Pid = 0;
    try {
      await lockClient.query("BEGIN");
      const { rows: pidRows } = await lockClient.query<{ pid: number }>(
        "SELECT pg_backend_pid()::int AS pid",
      );
      const lockClientPid = must(pidRows[0]?.pid, "lockClient pid");
      await lockClient.query("SELECT id FROM statement_transaction WHERE id = $1 FOR UPDATE", [
        d1.id,
      ]);

      const p1 = settle(
        loans.recordDirectorLoan(owner, co.id, {
          transactionId: d1.id,
          evidenceHash: d1.evidenceHash,
          approvalId: sharedApprovalId,
        }),
      );
      for (let attempt = 0; attempt < 50; attempt++) {
        const waiting = await admin.query<{ pid: number }>(
          `SELECT pid::int AS pid FROM pg_stat_activity
           WHERE $1 = ANY(pg_blocking_pids(pid))`,
          [lockClientPid],
        );
        if (waiting.rows[0]?.pid) {
          p1Pid = waiting.rows[0].pid;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const p2 = settle(
        loans.recordDirectorLoan(owner, co.id, {
          transactionId: d2.id,
          evidenceHash: d2.evidenceHash,
          approvalId: sharedApprovalId,
        }),
      );
      if (p1Pid > 0) {
        for (let attempt = 0; attempt < 50; attempt++) {
          const blocked = await admin.query<{ pid: number }>(
            `SELECT pid::int AS pid FROM pg_stat_activity
             WHERE $1 = ANY(pg_blocking_pids(pid))`,
            [p1Pid],
          );
          if (blocked.rows[0]?.pid) {
            p2Pid = blocked.rows[0].pid;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }

      await lockClient.query("COMMIT");
      disjointOutcomes = await Promise.all([p1, p2]);
    } finally {
      await lockClient.query("ROLLBACK").catch(() => {});
      lockClient.release();
    }
    expect(p1Pid).toBeGreaterThan(0);
    expect(p2Pid).toBeGreaterThan(0);
    expect(disjointOutcomes[0]?.status).toBe("fulfilled");
    expect(disjointOutcomes[1]).toMatchObject({
      status: "rejected",
      reason: { code: "conflict" },
    });
    // Identical retry of the winner MUST still succeed!
    await loans.recordDirectorLoan(owner, co.id, {
      transactionId: d1.id,
      evidenceHash: d1.evidenceHash,
      approvalId: sharedApprovalId,
    });
  });

  it("rejects blank opening-balance operationId and protects replacement invoice-match classifications by matchId", async () => {
    const owner = await seedUser(db, "Hardening Match Owner", "hardening-match-owner");
    const companies = companyStore(db);
    const statements = statementStore(db);
    const openingBalances = openingBalanceStore(db);
    const co = await companies.createCompany(owner, "Hardening Match Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const csv2 = makeRevolutCsv([
      {
        date: "2026-05-12",
        id: "hd-inv-pay",
        type: "TOPUP",
        desc: "Customer deposit",
        amount: "250.00",
        balance: "485.00",
      },
    ]);
    const prev2 = await statements.preview(owner, co.id, csv2);
    await statements.confirm(owner, co.id, csv2, prev2.fileHash);
    const txs2 = await statements.listTransactions(owner, co.id);
    const tx2 = (src: string) =>
      must(
        txs2.find((r) => r.transactionId === src),
        src,
      );

    // Missing/blank operationId on authoritative opening balance save MUST be rejected:
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Missing Op GBP",
        currency: "GBP",
        amount: "100.00",
        asOfDate: "2026-04-30",
        operationId: "   ",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Invoice-match reversal targeting matchId leaves replacement match B paid AND
    // replaying the original reversed match approvalId MUST reject without re-matching invoice A!
    const invoices = invoiceStore(db);
    const payments = paymentStore(db);
    const seller = {
      name: "Hardening Ltd",
      addressLine1: "1 High St",
      addressLine2: "",
      city: "London",
      postalCode: "SW1A 1AA",
      country: "United Kingdom",
      email: "billing@hardening.test",
    };
    const buyer = {
      id: "buyer-a",
      name: "Client A",
      addressLine1: "2 Road",
      addressLine2: "",
      city: "London",
      postalCode: "EC1A 1BB",
      country: "United Kingdom",
      email: "ap@client.test",
    };
    const draftA = await invoices.createDraft(owner, co.id, {
      customer: buyer.name,
      buyer,
      seller,
      description: "Invoice A",
      amount: "250.00",
      currency: "GBP",
      issueDate: "2026-05-01",
      dueDate: "2026-05-31",
    });
    const invA = await invoices.issue(owner, co.id, draftA.id, draftA.version, draftA.invoice);
    const draftB = await invoices.createDraft(owner, co.id, {
      customer: buyer.name,
      buyer,
      seller,
      description: "Invoice B",
      amount: "250.00",
      currency: "GBP",
      issueDate: "2026-05-01",
      dueDate: "2026-05-31",
    });
    const invB = await invoices.issue(owner, co.id, draftB.id, draftB.version, draftB.invoice);

    const invPayTx = tx2("hd-inv-pay");
    const matchAApprovalId = randomUUID();
    await payments.matchPayment(owner, co.id, {
      approvalId: matchAApprovalId,
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      invoiceId: invA.id,
      invoiceVersion: invA.version,
    });
    const matchAId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === invPayTx.id)
        ?.matchedInvoice?.matchId,
      "match A id",
    );
    await payments.reversePaymentMatch(owner, co.id, {
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      matchId: matchAId,
      reason: "Matched wrong invoice",
    });
    // Replaying the original match A approvalId after reversal MUST reject and leave invoice A unpaid (H1)!
    await expect(
      payments.matchPayment(owner, co.id, {
        approvalId: matchAApprovalId,
        transactionId: invPayTx.id,
        evidenceHash: invPayTx.evidenceHash,
        invoiceId: invA.id,
        invoiceVersion: invA.version,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await invoices.loadInvoice(owner, co.id, invA.id))?.invoice.payment).toBeUndefined();

    await payments.matchPayment(owner, co.id, {
      approvalId: randomUUID(),
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      invoiceId: invB.id,
      invoiceVersion: invB.version,
    });
    // Retrying match A's reversal (identical OR conflicting reason) MUST leave invoice B PAID!
    await payments.reversePaymentMatch(owner, co.id, {
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      matchId: matchAId,
      reason: "Matched wrong invoice",
    });
    await expect(
      payments.reversePaymentMatch(owner, co.id, {
        transactionId: invPayTx.id,
        evidenceHash: invPayTx.evidenceHash,
        matchId: matchAId,
        reason: "Different stale reason",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await invoices.loadInvoice(owner, co.id, invB.id))?.invoice.payment?.lineId).toBe(
      invPayTx.id,
    );

    // Reverse match B -> rematch the SAME invoice A under fresh approvalId -> retrying original
    // matchAApprovalId MUST REJECT because active matchId differs from original matchAId!
    const matchBId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === invPayTx.id)
        ?.matchedInvoice?.matchId,
      "match B id",
    );
    await payments.reversePaymentMatch(owner, co.id, {
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      matchId: matchBId,
      reason: "Switching back to invoice A",
    });
    const rematchAApprovalId = randomUUID();
    await payments.matchPayment(owner, co.id, {
      approvalId: rematchAApprovalId,
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      invoiceId: invA.id,
      invoiceVersion: invA.version,
    });
    await expect(
      payments.matchPayment(owner, co.id, {
        approvalId: matchAApprovalId,
        transactionId: invPayTx.id,
        evidenceHash: invPayTx.evidenceHash,
        invoiceId: invA.id,
        invoiceVersion: invA.version,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await payments.matchPayment(owner, co.id, {
      approvalId: rematchAApprovalId,
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      invoiceId: invA.id,
      invoiceVersion: invA.version,
    });
  });

  it("protects replacement bank expenses by approvalGeneration across reversals, category changes, and retries", async () => {
    const owner = await seedUser(db, "Hardening Exp Gen Owner", "hardening-exp-gen");
    const companies = companyStore(db);
    const statements = statementStore(db);
    const co = await companies.createCompany(owner, "Hardening Exp Gen Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const csvExp = makeRevolutCsv([
      {
        date: "2026-05-13",
        id: "hd-exp-pay",
        type: "CARD_PAYMENT",
        desc: "Supplier charge",
        amount: "-45.00",
        balance: "440.00",
      },
    ]);
    const prevExp = await statements.preview(owner, co.id, csvExp);
    await statements.confirm(owner, co.id, csvExp, prevExp.fileHash);
    const txsExp = await statements.listTransactions(owner, co.id);
    const tx2 = (src: string) =>
      must(
        txsExp.find((r) => r.transactionId === src),
        src,
      );

    // Bank-expense reversal targeting approvalGeneration leaves reapproved generation 2 active,
    // replaying original expense approvalId after reversal MUST reject, and stale category
    // change targeting generation 1 MUST NOT modify generation 2!
    const expenses = expenseStore(db);
    const treatments = bankTreatmentStore(db);
    const cats = (await categoryStore(db).loadCategories(owner, co.id)).items;
    const officeCat = must(
      cats.find((c) => c.id === "office"),
      "office cat",
    );
    const payrollCat = must(
      cats.find((c) => c.id === "payroll"),
      "payroll cat",
    );
    const expPayTx = tx2("hd-exp-pay");
    const expGen1ApprovalId = randomUUID();
    await expenses.recordExpense(owner, co.id, {
      approvalId: expGen1ApprovalId,
      transactionId: expPayTx.id,
      evidenceHash: expPayTx.evidenceHash,
      category: officeCat.id,
      categoryName: officeCat.name,
    });
    const gen1 = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === expPayTx.id)
        ?.expenseApprovalGeneration,
      "expense gen 1",
    );
    expect(gen1).toBe(1);
    await treatments.reverseExpense(owner, co.id, {
      transactionId: expPayTx.id,
      evidenceHash: expPayTx.evidenceHash,
      approvalGeneration: gen1,
      reason: "Wrong category",
    });
    // Replaying gen 1 approvalId after reversal MUST reject and leave expense inactive (H1)!
    await expect(
      expenses.recordExpense(owner, co.id, {
        approvalId: expGen1ApprovalId,
        transactionId: expPayTx.id,
        evidenceHash: expPayTx.evidenceHash,
        category: officeCat.id,
        categoryName: officeCat.name,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === expPayTx.id)
        ?.expenseCategory,
    ).toBeNull();

    // Reapprove as office at generation 2, category revision 0 -> stale category change for gen 1 MUST reject (H2)!
    await expenses.recordExpense(owner, co.id, {
      approvalId: randomUUID(),
      transactionId: expPayTx.id,
      evidenceHash: expPayTx.evidenceHash,
      category: officeCat.id,
      categoryName: officeCat.name,
    });
    const gen2 = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === expPayTx.id)
        ?.expenseApprovalGeneration,
      "expense gen 2",
    );
    expect(gen2).toBe(2);
    await expect(
      expenses.changeExpenseCategories(owner, co.id, {
        approvalId: randomUUID(),
        category: payrollCat.id,
        categoryName: payrollCat.name,
        transactions: [
          {
            transactionId: expPayTx.id,
            evidenceHash: expPayTx.evidenceHash,
            category: officeCat.id,
            categoryName: officeCat.name,
            categoryRevision: 0,
            approvalGeneration: gen1,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Category change with matching gen 2 succeeds cleanly; retrying gen 1 reversal still leaves gen 2 active!
    await expenses.changeExpenseCategories(owner, co.id, {
      approvalId: randomUUID(),
      category: payrollCat.id,
      categoryName: payrollCat.name,
      transactions: [
        {
          transactionId: expPayTx.id,
          evidenceHash: expPayTx.evidenceHash,
          category: officeCat.id,
          categoryName: officeCat.name,
          categoryRevision: 0,
          approvalGeneration: gen2,
        },
      ],
    });
    await treatments.reverseExpense(owner, co.id, {
      transactionId: expPayTx.id,
      evidenceHash: expPayTx.evidenceHash,
      approvalGeneration: gen1,
      reason: "Wrong category",
    });
    await expect(
      treatments.reverseExpense(owner, co.id, {
        transactionId: expPayTx.id,
        evidenceHash: expPayTx.evidenceHash,
        approvalGeneration: gen1,
        reason: "Different stale reason",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const afterStaleExpenseReversal = (await statements.listTransactions(owner, co.id)).find(
      (r) => r.id === expPayTx.id,
    );
    expect(afterStaleExpenseReversal?.expenseCategory).toBe(payrollCat.id);
    expect(afterStaleExpenseReversal?.expenseApprovalGeneration).toBe(2);

    // M1: Original gen 1 office expense approvalId MUST NOT acknowledge replacement gen 2 payroll expense!
    await expect(
      expenses.recordExpense(owner, co.id, {
        approvalId: expGen1ApprovalId,
        transactionId: expPayTx.id,
        evidenceHash: expPayTx.evidenceHash,
        category: officeCat.id,
        categoryName: officeCat.name,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("orders concurrent NFC/NFD batch loan approval IDs deterministically without deadlocks", async () => {
    const owner = await seedUser(db, "Unicode Lock Owner", "unicode-lock-owner");
    const companies = companyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const co = await companies.createCompany(owner, "Unicode Lock Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const settle = <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> =>
      promise.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason }),
      );

    // M2: Locale-independent total ordering prevents deadlocks when concurrent batch loan approvals
    // pass Unicode canonically equivalent (NFC vs NFD) approval IDs in opposite input orders!
    const csv3 = makeRevolutCsv([
      {
        date: "2026-05-14",
        id: "hd-unicode-1",
        type: "TOPUP",
        desc: "Unicode 1",
        amount: "20.00",
        balance: "460.00",
      },
      {
        date: "2026-05-15",
        id: "hd-unicode-2",
        type: "TOPUP",
        desc: "Unicode 2",
        amount: "25.00",
        balance: "485.00",
      },
    ]);
    const prev3 = await statements.preview(owner, co.id, csv3);
    await statements.confirm(owner, co.id, csv3, prev3.fileHash);
    const txs3 = await statements.listTransactions(owner, co.id);
    const tx3 = (src: string) =>
      must(
        txs3.find((r) => r.transactionId === src),
        src,
      );
    const u1 = tx3("hd-unicode-1");
    const u2 = tx3("hd-unicode-2");
    const nfcId = `batch-\u00e9-${randomUUID()}`;
    const nfdId = nfcId.replace("\u00e9", "e\u0301");
    expect(nfcId.localeCompare(nfdId)).toBe(0);
    expect(nfcId === nfdId).toBe(false);
    // Code-unit order puts nfdId ("e\u0301", U+0065) strictly BEFORE nfcId ("\u00e9", U+00E9).
    // Hold an uncommitted claim on nfdId in `blocker`, launch Batch A in opposite input order
    // [nfcId, nfdId], wait until Batch A blocks on `blocker`, then probe nfcId inside `blocker`:
    //   - Fixed code-unit order: Batch A tries nfdId first, never touches nfcId yet -> probe succeeds!
    //   - Broken localeCompare:  Batch A claims nfcId first then blocks on nfdId -> probe deadlocks (40P01)!
    const firstByCodeUnit = nfdId < nfcId ? nfdId : nfcId;
    const secondByCodeUnit = nfdId < nfcId ? nfcId : nfdId;
    const blocker = await db.connect();
    let batchAPid = 0;
    let probeDeadlocked = false;
    let uniOutcomes: PromiseSettledResult<void>[];
    try {
      await blocker.query("BEGIN");
      const { rows: bPidRows } = await blocker.query<{ pid: number }>(
        "SELECT pg_backend_pid()::int AS pid",
      );
      const blockerPid = must(bPidRows[0]?.pid, "blocker pid");
      await blocker.query(
        `INSERT INTO director_loan_advance_approval (company_id, approved_by, approval_id, confirmation)
         VALUES ($1, $2, $3, '[]'::jsonb)`,
        [co.id, owner, firstByCodeUnit],
      );
      const up1 = settle(
        loans.recordDirectorLoans(owner, co.id, [
          { transactionId: u1.id, evidenceHash: u1.evidenceHash, approvalId: secondByCodeUnit },
          { transactionId: u2.id, evidenceHash: u2.evidenceHash, approvalId: firstByCodeUnit },
        ]),
      );
      for (let attempt = 0; attempt < 50; attempt++) {
        const waiting = await admin.query<{ pid: number }>(
          "SELECT pid::int AS pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [blockerPid],
        );
        if (waiting.rows[0]?.pid) {
          batchAPid = waiting.rows[0].pid;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // Probe secondByCodeUnit inside blocker: succeeds immediately iff Batch A did NOT claim it first!
      try {
        await blocker.query("SAVEPOINT probe_second_key");
        await blocker.query(
          `INSERT INTO director_loan_advance_approval (company_id, approved_by, approval_id, confirmation)
           VALUES ($1, $2, $3, '[]'::jsonb)`,
          [co.id, owner, secondByCodeUnit],
        );
        await blocker.query("ROLLBACK TO SAVEPOINT probe_second_key");
      } catch (err) {
        if ((err as { code?: string }).code === "40P01") {
          probeDeadlocked = true;
        } else {
          throw err;
        }
      }
      const up2 = settle(
        loans.recordDirectorLoans(owner, co.id, [
          { transactionId: u2.id, evidenceHash: u2.evidenceHash, approvalId: firstByCodeUnit },
          { transactionId: u1.id, evidenceHash: u1.evidenceHash, approvalId: secondByCodeUnit },
        ]),
      );
      await blocker.query("ROLLBACK");
      uniOutcomes = await Promise.all([up1, up2]);
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }
    expect(batchAPid).toBeGreaterThan(0);
    expect(probeDeadlocked).toBe(false);
    expect(uniOutcomes[0]?.status).toBe("fulfilled");
    expect(uniOutcomes[1]?.status).toBe("fulfilled");
  });

  it("keeps already-completed reversals and approvals idempotent after a period lock covers their dates", async () => {
    const owner = await seedUser(db, "Period Lock Retry Owner", "period-lock-retry");
    const companies = companyStore(db);
    const parties = partyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const expenses = expenseStore(db);
    const payments = paymentStore(db);
    const invoices = invoiceStore(db);
    const treatments = bankTreatmentStore(db);
    const openingBalances = openingBalanceStore(db);
    const cats = categoryStore(db);
    const co = await companies.createCompany(owner, "Lock Retry Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const ownerParty = must(
      (await parties.listParties(owner, co.id)).find((p) => p.linkedUserId === owner),
      "owner party",
    );
    const officeCat = must(
      (await cats.loadCategories(owner, co.id)).items.find((c) => c.id === "office"),
      "office category",
    );

    const csvLock = makeRevolutCsv([
      {
        date: "2026-05-12",
        id: "hd-lock-inv-pay",
        type: "TOPUP",
        desc: "Customer payment",
        amount: "250.00",
        balance: "250.00",
      },
      {
        date: "2026-05-13",
        id: "hd-lock-active-exp",
        type: "CARD_PAYMENT",
        desc: "Active expense",
        amount: "-45.00",
        balance: "205.00",
      },
      {
        date: "2026-05-16",
        id: "hd-lock-exp",
        type: "CARD_PAYMENT",
        desc: "Pre-lock expense",
        amount: "-15.00",
        balance: "190.00",
      },
      {
        date: "2026-05-17",
        id: "hd-lock-adv",
        type: "TOPUP",
        desc: "Pre-lock advance",
        amount: "40.00",
        balance: "230.00",
      },
      {
        date: "2026-05-18",
        id: "hd-lock-rep",
        type: "TRANSFER",
        desc: "Pre-lock repayment",
        amount: "-10.00",
        balance: "220.00",
      },
    ]);
    const prevLock = await statements.preview(owner, co.id, csvLock);
    await statements.confirm(owner, co.id, csvLock, prevLock.fileHash);
    const txsLock = await statements.listTransactions(owner, co.id);
    const tx3 = (src: string) =>
      must(
        txsLock.find((r) => r.transactionId === src),
        src,
      );

    // Seed an active expense (for verifying a NEW post-lock reversal still rejects) and a reversed
    // invoice payment match (for verifying completed payment-match reversal retries stay idempotent).
    const expPayTx = tx3("hd-lock-active-exp");
    await expenses.recordExpense(owner, co.id, {
      approvalId: randomUUID(),
      transactionId: expPayTx.id,
      evidenceHash: expPayTx.evidenceHash,
      category: officeCat.id,
      categoryName: officeCat.name,
    });
    const invPayTx = tx3("hd-lock-inv-pay");
    const invTerms = {
      customer: BUYER.name,
      buyer: BUYER,
      description: "Lock test service",
      amount: "250.00",
      currency: "GBP" as const,
      issueDate: "2026-05-10",
      dueDate: "2026-06-10",
      seller: SELLER,
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [
            {
              id: "l1",
              description: "Consulting",
              quantity: "1",
              rate: "250.00",
              unit: "day",
            },
          ],
        },
      ],
    };
    const invDraft = await invoices.createDraft(owner, co.id, invTerms);
    const invIssued = await invoices.issue(owner, co.id, invDraft.id, invDraft.version, invTerms);
    await payments.matchPayment(owner, co.id, {
      approvalId: randomUUID(),
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      invoiceId: invIssued.id,
      invoiceVersion: invIssued.version,
    });
    const matchBId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === invPayTx.id)
        ?.matchedInvoice?.matchId,
      "match B id",
    );
    await payments.reversePaymentMatch(owner, co.id, {
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      matchId: matchBId,
      reason: "Switching back to invoice A",
    });

    // Seed a prior director-loan balance so lockRepTx can repay against it before locking.
    await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: ownerParty.id,
      currency: "GBP",
      amount: "100.00",
      asOfDate: "2026-05-01",
      operationId: randomUUID(),
    });

    // M3: Already-completed operations remain idempotent AFTER a period lock covers their dates,
    // while genuinely new mutations on locked dates still reject with conflict!
    const lockExpTx = tx3("hd-lock-exp");
    const lockAdvTx = tx3("hd-lock-adv");
    const lockRepTx = tx3("hd-lock-rep");
    await expenses.recordExpense(owner, co.id, {
      approvalId: randomUUID(),
      transactionId: lockExpTx.id,
      evidenceHash: lockExpTx.evidenceHash,
      category: officeCat.id,
      categoryName: officeCat.name,
    });
    await treatments.reverseExpense(owner, co.id, {
      transactionId: lockExpTx.id,
      evidenceHash: lockExpTx.evidenceHash,
      approvalGeneration: 1,
      reason: "Reversed before lock",
    });

    await loans.recordDirectorLoan(owner, co.id, {
      transactionId: lockAdvTx.id,
      evidenceHash: lockAdvTx.evidenceHash,
      approvalId: randomUUID(),
    });
    const lockAdvRecordId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === lockAdvTx.id)
        ?.directorLoanId ?? undefined,
      "lock adv recordId",
    );
    await loans.reverseDirectorLoanAdvance(owner, co.id, {
      transactionId: lockAdvTx.id,
      evidenceHash: lockAdvTx.evidenceHash,
      recordId: lockAdvRecordId,
      reason: "Advance reversed before lock",
    });

    const repPreview = await loans.previewDirectorLoanRepayment(owner, co.id, {
      transactionId: lockRepTx.id,
      evidenceHash: lockRepTx.evidenceHash,
      partyId: ownerParty.id,
    });
    await loans.recordDirectorLoanRepayment(owner, co.id, {
      transactionId: lockRepTx.id,
      evidenceHash: lockRepTx.evidenceHash,
      partyId: ownerParty.id,
      expectedBefore: repPreview.before,
      previewToken: repPreview.previewToken,
    });
    const lockRepRecordId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === lockRepTx.id)
        ?.directorLoanRepaymentId ?? undefined,
      "lock rep recordId",
    );
    await loans.reverseDirectorLoanRepayment(owner, co.id, {
      transactionId: lockRepTx.id,
      evidenceHash: lockRepTx.evidenceHash,
      recordId: lockRepRecordId,
      reason: "Repayment reversed before lock",
    });

    const preLockWalletOpId = randomUUID();
    const preLockWallet = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Lock Retry GBP",
      currency: "GBP",
      amount: "75.00",
      asOfDate: "2026-05-01",
      operationId: preLockWalletOpId,
    });
    const preLockDlOpId = randomUUID();
    const preLockDl = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: ownerParty.id,
      currency: "CAD",
      amount: "90.00",
      asOfDate: "2026-05-01",
      operationId: preLockDlOpId,
    });

    // Now lock the books through 2026-05-31!
    const periodLocks = periodLockStore(db);
    await periodLocks.updateLockDate(owner, co.id, { lockDate: "2026-05-31" });

    // All 6 exact retries MUST succeed idempotently despite the period lock!
    await treatments.reverseExpense(owner, co.id, {
      transactionId: lockExpTx.id,
      evidenceHash: lockExpTx.evidenceHash,
      approvalGeneration: 1,
      reason: "Reversed before lock",
    });
    await payments.reversePaymentMatch(owner, co.id, {
      transactionId: invPayTx.id,
      evidenceHash: invPayTx.evidenceHash,
      matchId: matchBId,
      reason: "Switching back to invoice A",
    });
    await loans.reverseDirectorLoanAdvance(owner, co.id, {
      transactionId: lockAdvTx.id,
      evidenceHash: lockAdvTx.evidenceHash,
      recordId: lockAdvRecordId,
      reason: "Advance reversed before lock",
    });
    await loans.reverseDirectorLoanRepayment(owner, co.id, {
      transactionId: lockRepTx.id,
      evidenceHash: lockRepTx.evidenceHash,
      recordId: lockRepRecordId,
      reason: "Repayment reversed before lock",
    });
    expect(
      await openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Lock Retry GBP",
        currency: "GBP",
        amount: "75.00",
        asOfDate: "2026-05-01",
        operationId: preLockWalletOpId,
      }),
    ).toEqual(preLockWallet);
    expect(
      await openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "director-loan",
        partyId: ownerParty.id,
        currency: "CAD",
        amount: "90.00",
        asOfDate: "2026-05-01",
        operationId: preLockDlOpId,
      }),
    ).toEqual(preLockDl);

    // Genuinely NEW mutations inside the locked period MUST still be rejected!
    await expect(
      treatments.reverseExpense(owner, co.id, {
        transactionId: expPayTx.id,
        evidenceHash: expPayTx.evidenceHash,
        approvalGeneration: 1,
        reason: "New reversal after lock",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "New Locked Wallet GBP",
        currency: "GBP",
        amount: "10.00",
        asOfDate: "2026-05-01",
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Lock Retry GBP",
        currency: "GBP",
        amount: "80.00",
        asOfDate: "2026-05-01",
        expectedId: preLockWallet.id,
        expectedRevision: preLockWallet.revision,
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("prevents three-way deadlocks across loans, personal expenses, and receipt linking or unlinking", async () => {
    const companies = companyStore(db);
    const parties = partyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const personal = personalExpenseStore(db);
    const receipts = receiptStore(db);
    const cats = categoryStore(db);

    const owner = await seedUser(db, "Owner Three-Way", "owner-3way");
    const bookkeeper = await seedUser(db, "Bookkeeper Three-Way", "bk-3way");
    const accountant = await seedUser(db, "Accountant Three-Way", "acc-3way");
    const co = await companies.createCompany(owner, "Three-Way Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    await addMember(db, co.id, bookkeeper, "bookkeeper");
    await addMember(db, co.id, accountant, "accountant");
    const ownerParty = must(
      (await parties.listParties(owner, co.id)).find((p) => p.linkedUserId === owner),
      "owner party",
    );
    const officeCat = must(
      (await cats.loadCategories(owner, co.id)).items.find((c) => c.id === "office"),
      "office category",
    );

    const csv = makeRevolutCsv([
      {
        date: "2026-06-05",
        id: "tw-topup-1",
        type: "TOPUP",
        desc: "Director funding",
        amount: "200.00",
        balance: "200.00",
      },
      {
        date: "2026-06-06",
        id: "tw-exp-1",
        type: "CARD_PAYMENT",
        desc: "Office supplies",
        amount: "-25.00",
        balance: "175.00",
      },
    ]);
    const prev = await statements.preview(owner, co.id, csv);
    await statements.confirm(owner, co.id, csv, prev.fileHash);
    const txs = await statements.listTransactions(owner, co.id);
    const topupTx = must(
      txs.find((r) => r.transactionId === "tw-topup-1"),
      "tw-topup-1",
    );
    const expTx = must(
      txs.find((r) => r.transactionId === "tw-exp-1"),
      "tw-exp-1",
    );

    const uploadedReceipt = await receipts.uploadReceipt(
      owner,
      co.id,
      new File([Buffer.from("%PDF-1.4\n%%EOF\n")], "receipt.pdf", {
        type: "application/pdf",
      }),
    );

    const settle = <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> =>
      promise.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason }),
      );
    const holder = await db.connect();
    let blockedCount = 0;
    let ownerOutcome: PromiseSettledResult<void>;
    let bookkeeperOutcome: PromiseSettledResult<unknown>;
    let accountantOutcome: PromiseSettledResult<void>;
    try {
      await holder.query("BEGIN");
      const { rows: hPidRows } = await holder.query<{ pid: number }>(
        "SELECT pg_backend_pid()::int AS pid",
      );
      const holderPid = must(hPidRows[0]?.pid, "holder pid");
      await holder.query("SELECT id FROM statement_transaction WHERE id = $1 FOR UPDATE", [
        topupTx.id,
      ]);

      const ownerReq = settle(
        loans.recordDirectorLoan(owner, co.id, {
          transactionId: topupTx.id,
          evidenceHash: topupTx.evidenceHash,
          approvalId: randomUUID(),
          partyId: ownerParty.id,
        }),
      );
      const accountantReq = settle(
        receipts.setReceiptLink(accountant, co.id, uploadedReceipt.id, null, topupTx.id),
      );
      for (let attempt = 0; attempt < 50; attempt++) {
        const waiting = await admin.query<{ count: number }>(
          `WITH direct AS (
             SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
           )
           SELECT count(DISTINCT pid)::int AS count
           FROM pg_stat_activity
           WHERE pid IN (SELECT pid FROM direct)
              OR EXISTS (SELECT 1 FROM direct d WHERE d.pid = ANY(pg_blocking_pids(pg_stat_activity.pid)))`,
          [holderPid],
        );
        blockedCount = waiting.rows[0]?.count ?? 0;
        if (blockedCount >= 2) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const bookkeeperReq = settle(
        personal.recordPersonalExpense(bookkeeper, co.id, {
          approvalId: randomUUID(),
          supplier: "Stationery Shop",
          date: "2026-06-05",
          amount: { currency: "GBP", minorUnits: "1500" },
          category: officeCat.id,
          categoryName: officeCat.name,
          purpose: "Notebooks",
          receiptId: uploadedReceipt.id,
          partyId: ownerParty.id,
        }),
      );
      bookkeeperOutcome = await bookkeeperReq;
      await holder.query("COMMIT");
      [ownerOutcome, accountantOutcome] = await Promise.all([ownerReq, accountantReq]);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
    expect(blockedCount).toBe(2);
    expect(bookkeeperOutcome.status).toBe("fulfilled");
    expect(ownerOutcome.status).toBe("fulfilled");
    expect(accountantOutcome).toMatchObject({
      status: "rejected",
      reason: { code: "conflict" },
    });

    // Unlink path lock order: setReceiptLink(receipt, tx, null) MUST lock statement_transaction BEFORE receipt!
    const unlinkReceipt = await receipts.uploadReceipt(
      owner,
      co.id,
      new File([Buffer.from("%PDF-1.4\n%unlink-lock-test\n%%EOF\n")], "unlink-test.pdf", {
        type: "application/pdf",
      }),
    );
    await receipts.setReceiptLink(owner, co.id, unlinkReceipt.id, null, expTx.id);
    const unlinkHolder = await db.connect();
    let unlinkBlocked = 0;
    try {
      await unlinkHolder.query("BEGIN");
      const { rows: uPid } = await unlinkHolder.query<{ pid: number }>(
        "SELECT pg_backend_pid()::int AS pid",
      );
      const uHolderPid = must(uPid[0]?.pid, "unlinkHolder pid");
      await unlinkHolder.query("SELECT id FROM statement_transaction WHERE id = $1 FOR UPDATE", [
        expTx.id,
      ]);
      const unlinkReq = settle(
        receipts.setReceiptLink(accountant, co.id, unlinkReceipt.id, expTx.id, null),
      );
      for (let attempt = 0; attempt < 50; attempt++) {
        const waiting = await admin.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [uHolderPid],
        );
        unlinkBlocked = waiting.rows[0]?.count ?? 0;
        if (unlinkBlocked >= 1) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const receiptLockCheck = await db.query(
        "SELECT id FROM receipt WHERE id = $1 FOR UPDATE NOWAIT",
        [unlinkReceipt.id],
      );
      expect(receiptLockCheck.rowCount).toBe(1);
      await unlinkHolder.query("COMMIT");
      expect((await unlinkReq).status).toBe("fulfilled");
    } finally {
      await unlinkHolder.query("ROLLBACK").catch(() => {});
      unlinkHolder.release();
    }
    expect(unlinkBlocked).toBe(1);
  });

  it("rejects malformed UTF-16 surrogates, NUL bytes, and over-length keys on constrained receipt stores with domain validation errors", async () => {
    const companies = companyStore(db);
    const statements = statementStore(db);
    const loans = directorLoanStore(db);
    const personal = personalExpenseStore(db);
    const expenses = expenseStore(db);
    const payments = paymentStore(db);
    const openingBalances = openingBalanceStore(db);
    const bankRules = bankRuleStore(db);
    const cats = categoryStore(db);

    const owner = await seedUser(db, "Key Validation Owner", "key-val-owner");
    const co = await companies.createCompany(owner, "Key Validation Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const officeCat = must(
      (await cats.loadCategories(owner, co.id)).items.find((c) => c.id === "office"),
      "office category",
    );
    const csv = makeRevolutCsv([
      {
        date: "2026-06-05",
        id: "kv-topup-1",
        type: "TOPUP",
        desc: "Director funding",
        amount: "200.00",
        balance: "200.00",
      },
      {
        date: "2026-06-06",
        id: "kv-exp-1",
        type: "CARD_PAYMENT",
        desc: "Office supplies",
        amount: "-25.00",
        balance: "175.00",
      },
    ]);
    const prev = await statements.preview(owner, co.id, csv);
    await statements.confirm(owner, co.id, csv, prev.fileHash);
    const txs = await statements.listTransactions(owner, co.id);
    const topupTx = must(
      txs.find((r) => r.transactionId === "kv-topup-1"),
      "kv-topup-1",
    );
    const expTx = must(
      txs.find((r) => r.transactionId === "kv-exp-1"),
      "kv-exp-1",
    );

    const loneSurrogate = "bad-\uD800-key";
    const nulKey = "bad-\u0000-key";
    const over120Key = "x".repeat(121);
    const over120EmojiKey = "\u{1F9FE}".repeat(121);
    const exact120EmojiKey = "\u{1F9FE}".repeat(120);
    const oversizedIndexKey = Array.from({ length: 96 }, () => randomUUID()).join("");

    // L1: 120 Unicode code points (240 UTF-16 code units) MUST be accepted to match PostgreSQL length().
    await expenses.recordExpense(owner, co.id, {
      approvalId: ` ${exact120EmojiKey} `,
      transactionId: expTx.id,
      evidenceHash: expTx.evidenceHash,
      category: officeCat.id,
      categoryName: officeCat.name,
    });
    // Exact DB constraints on all 4 new 0040 receipt tables MUST accept valid boundary 'v' keys
    // (proving \u000B is vertical tab, not literal 'v') and reject both space- and vertical-tab-padded keys!
    const validBoundaryVKey = "valid-key-v";
    const verticalTabPaddedKey = "\u000Bvt-key\u000B";
    await db.query(
      `INSERT INTO statement_expense_approval (company_id, approved_by, approval_id, confirmation)
       VALUES ($1, $2, $3, '{}'::jsonb)`,
      [co.id, owner, validBoundaryVKey],
    );
    await db.query(
      `INSERT INTO director_loan_advance_approval (company_id, approved_by, approval_id, confirmation)
       VALUES ($1, $2, $3, '{}'::jsonb)`,
      [co.id, owner, validBoundaryVKey],
    );
    await db.query(
      `INSERT INTO invoice_payment_match_approval (company_id, approved_by, approval_id, confirmation)
       VALUES ($1, $2, $3, '{}'::jsonb)`,
      [co.id, owner, validBoundaryVKey],
    );
    await db.query(
      `INSERT INTO company_opening_balance_operation
         (company_id, recorded_by, operation_id, request_fingerprint, balance_id, resulting_revision)
       VALUES ($1, $2, $3, '{}'::jsonb, $4, 1)`,
      [co.id, owner, validBoundaryVKey, randomUUID()],
    );
    for (const paddedKey of [" padded-db-key ", verticalTabPaddedKey]) {
      await expect(
        db.query(
          `INSERT INTO statement_expense_approval (company_id, approved_by, approval_id, confirmation)
           VALUES ($1, $2, $3, '{}'::jsonb)`,
          [co.id, owner, paddedKey],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        db.query(
          `INSERT INTO director_loan_advance_approval (company_id, approved_by, approval_id, confirmation)
           VALUES ($1, $2, $3, '{}'::jsonb)`,
          [co.id, owner, paddedKey],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        db.query(
          `INSERT INTO invoice_payment_match_approval (company_id, approved_by, approval_id, confirmation)
           VALUES ($1, $2, $3, '{}'::jsonb)`,
          [co.id, owner, paddedKey],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        db.query(
          `INSERT INTO company_opening_balance_operation
             (company_id, recorded_by, operation_id, request_fingerprint, balance_id, resulting_revision)
           VALUES ($1, $2, $3, '{}'::jsonb, $4, 1)`,
          [co.id, owner, paddedKey, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }

    // L2: Oversized fresh keys exceeding PostgreSQL B-tree index limits MUST surface domain validation (never 54000).
    for (const badKey of [loneSurrogate, nulKey, oversizedIndexKey]) {
      await expect(
        expenses.recordExpenses(owner, co.id, {
          approvalId: badKey,
          category: "office",
          categoryName: "Office",
          transactions: [{ transactionId: expTx.id, evidenceHash: expTx.evidenceHash }],
        }),
      ).rejects.toMatchObject({ code: "validation" });
      await expect(
        expenses.changeExpenseCategories(owner, co.id, {
          approvalId: badKey,
          category: "payroll",
          categoryName: "Payroll",
          transactions: [
            {
              transactionId: expTx.id,
              evidenceHash: expTx.evidenceHash,
              category: "office",
              categoryName: "Office",
              categoryRevision: 0,
              approvalGeneration: 1,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "validation" });
      await expect(
        bankRules.applyBankRuleBatch(owner, co.id, {
          approvalId: badKey,
          items: [
            {
              transactionId: expTx.id,
              evidenceHash: expTx.evidenceHash,
              ruleId: randomUUID(),
              category: "office",
              categoryName: "Office",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "validation" });
    }
    for (const badKey of [loneSurrogate, nulKey]) {
      await expect(
        personal.recordPersonalExpense(owner, co.id, {
          approvalId: badKey,
          supplier: "Coffee House",
          date: "2026-06-05",
          amount: { currency: "GBP", minorUnits: "800" },
          category: officeCat.id,
          categoryName: officeCat.name,
          purpose: "Client meeting",
          receiptId: null,
        }),
      ).rejects.toMatchObject({ code: "validation" });
    }

    // All 4 receipt tables introduced in migration 0040 enforce <= 120 Unicode code points at domain validation
    // (returning domain "validation" errors rather than leaking PostgreSQL 23514 check violations).
    for (const badKey of [loneSurrogate, nulKey, over120Key, over120EmojiKey]) {
      await expect(
        loans.recordDirectorLoan(owner, co.id, {
          transactionId: topupTx.id,
          evidenceHash: topupTx.evidenceHash,
          approvalId: badKey,
        }),
      ).rejects.toMatchObject({ code: "validation" });
      await expect(
        expenses.recordExpense(owner, co.id, {
          approvalId: badKey,
          transactionId: expTx.id,
          evidenceHash: expTx.evidenceHash,
          category: officeCat.id,
          categoryName: officeCat.name,
        }),
      ).rejects.toMatchObject({ code: "validation" });
      await expect(
        payments.matchPayment(owner, co.id, {
          approvalId: badKey,
          transactionId: topupTx.id,
          evidenceHash: topupTx.evidenceHash,
          invoiceId: randomUUID(),
          invoiceVersion: 1,
        }),
      ).rejects.toMatchObject({ code: "validation" });
      await expect(
        openingBalances.saveOpeningBalance(owner, co.id, {
          accountKind: "wallet",
          provider: "revolut",
          account: "Main GBP",
          currency: "GBP",
          amount: "50.00",
          asOfDate: "2026-06-01",
          operationId: badKey,
        }),
      ).rejects.toMatchObject({ code: "validation" });
    }
  });

  it("preserves completed opening-balance retries after director archival and rejects mismatched counterparty retries", async () => {
    const companies = companyStore(db);
    const parties = partyStore(db);
    const personal = personalExpenseStore(db);
    const openingBalances = openingBalanceStore(db);
    const cats = categoryStore(db);

    const owner = await seedUser(db, "Archive Retry Owner", "arch-retry-owner");
    const co = await companies.createCompany(owner, "Archive Retry Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const ownerParty = must(
      (await parties.listParties(owner, co.id)).find((p) => p.linkedUserId === owner),
      "owner party",
    );
    const officeCat = must(
      (await cats.loadCategories(owner, co.id)).items.find((c) => c.id === "office"),
      "office category",
    );

    const alice = await parties.createParty(owner, co.id, {
      kind: "director",
      displayName: "Alice Archivable",
    });
    const archivedOpId = randomUUID();
    const savedAliceOpening = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "director-loan",
      partyId: alice.id,
      currency: "GBP",
      amount: "320.00",
      asOfDate: "2026-06-01",
      operationId: archivedOpId,
    });
    await parties.updateParty(owner, co.id, alice.id, { archived: true });

    expect(
      await openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "director-loan",
        partyId: alice.id,
        currency: "GBP",
        amount: "320.00",
        asOfDate: "2026-06-01",
        operationId: archivedOpId,
      }),
    ).toEqual(savedAliceOpening);

    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "director-loan",
        currency: "GBP",
        amount: "320.00",
        asOfDate: "2026-06-01",
        operationId: archivedOpId,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "director-loan",
        partyId: alice.id,
        currency: "EUR",
        amount: "100.00",
        asOfDate: "2026-06-01",
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const peOpId = randomUUID();
    await personal.recordPersonalExpense(owner, co.id, {
      approvalId: peOpId,
      supplier: "Coffee House",
      date: "2026-06-05",
      amount: { currency: "GBP", minorUnits: "800" },
      category: officeCat.id,
      categoryName: officeCat.name,
      purpose: "Client meeting",
      receiptId: null,
      partyId: ownerParty.id,
    });
    await expect(
      personal.recordPersonalExpense(owner, co.id, {
        approvalId: peOpId,
        supplier: "Coffee House",
        date: "2026-06-05",
        amount: { currency: "GBP", minorUnits: "800" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Client meeting",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("preserves exact personal-expense approval keys under concurrent retries and rejects different explicit counterparties", async () => {
    const companies = companyStore(db);
    const parties = partyStore(db);
    const personal = personalExpenseStore(db);
    const cats = categoryStore(db);

    const owner = await seedUser(db, "Owner Exact Key", "owner-exact");
    const co = await companies.createCompany(owner, "Exact Key Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const ownerParty = must(
      (await parties.listParties(owner, co.id)).find((p) => p.linkedUserId === owner),
      "owner party",
    );
    const bobParty = await parties.createParty(owner, co.id, {
      kind: "director",
      displayName: "Bob Co-Director",
    });
    const officeCat = must(
      (await cats.loadCategories(owner, co.id)).items.find((c) => c.id === "office"),
      "office category",
    );

    const rawKey = `pe-${randomUUID()}`;
    const paddedKey = `  ${rawKey}  `;
    const first = await personal.recordPersonalExpense(owner, co.id, {
      approvalId: paddedKey,
      supplier: "Stationer",
      date: "2026-06-05",
      amount: { currency: "GBP", minorUnits: "800" },
      category: officeCat.id,
      categoryName: officeCat.name,
      purpose: "Pens",
      receiptId: null,
      partyId: ownerParty.id,
    });
    const identicalPaddedRetry = await personal.recordPersonalExpense(owner, co.id, {
      approvalId: paddedKey,
      supplier: "Stationer",
      date: "2026-06-05",
      amount: { currency: "GBP", minorUnits: "800" },
      category: officeCat.id,
      categoryName: officeCat.name,
      purpose: "Pens",
      receiptId: null,
      partyId: ownerParty.id,
    });
    const trimmedRetry = await personal.recordPersonalExpense(owner, co.id, {
      approvalId: rawKey,
      supplier: "Stationer",
      date: "2026-06-05",
      amount: { currency: "GBP", minorUnits: "800" },
      category: officeCat.id,
      categoryName: officeCat.name,
      purpose: "Pens",
      receiptId: null,
      partyId: ownerParty.id,
    });
    expect(identicalPaddedRetry.id).toBe(first.id);
    expect(trimmedRetry.id).toBe(first.id);

    // Changed counterparty (explicit different director OR omitted partyId) using equivalent key MUST reject!
    await expect(
      personal.recordPersonalExpense(owner, co.id, {
        approvalId: rawKey,
        supplier: "Stationer",
        date: "2026-06-05",
        amount: { currency: "GBP", minorUnits: "800" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Pens",
        receiptId: null,
        partyId: bobParty.id,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      personal.recordPersonalExpense(owner, co.id, {
        approvalId: rawKey,
        supplier: "Stationer",
        date: "2026-06-05",
        amount: { currency: "GBP", minorUnits: "800" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Pens",
        receiptId: null,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Concurrent equivalent padded & trimmed submissions create exactly one expense!
    const concKey = `pe-conc-${randomUUID()}`;
    const [concA, concB] = await Promise.all([
      personal.recordPersonalExpense(owner, co.id, {
        approvalId: `  ${concKey}\u00A0`,
        supplier: "Bookshop",
        date: "2026-06-06",
        amount: { currency: "GBP", minorUnits: "1200" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Reference book",
        receiptId: null,
        partyId: ownerParty.id,
      }),
      personal.recordPersonalExpense(owner, co.id, {
        approvalId: concKey,
        supplier: "Bookshop",
        date: "2026-06-06",
        amount: { currency: "GBP", minorUnits: "1200" },
        category: officeCat.id,
        categoryName: officeCat.name,
        purpose: "Reference book",
        receiptId: null,
        partyId: ownerParty.id,
      }),
    ]);
    expect(concA.id).toBe(concB.id);
    expect(await personal.listPersonalExpenses(owner, co.id)).toHaveLength(2);
  });

  it("rejects invalid opening-balance accountKind discriminators without persisting rows", async () => {
    const companies = companyStore(db);
    const openingBalances = openingBalanceStore(db);
    const owner = await seedUser(db, "Owner Kind", "owner-kind");
    const co = await companies.createCompany(owner, "Kind Guard Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });

    for (const badKind of ["walet", "", null, undefined]) {
      await expect(
        openingBalances.saveOpeningBalance(owner, co.id, {
          accountKind: badKind as "wallet",
          provider: "revolut",
          account: "Main JPY",
          currency: "JPY",
          amount: "320",
          asOfDate: "2026-06-01",
          operationId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "validation" });
    }
    expect((await openingBalances.loadOpeningBalances(owner, co.id)).balances).toEqual([]);
  });

  it("preserves legacy pre-0040 padded personal-expense and batch-expense approval keys across upgrade without double-booking or reactivating reversals", async () => {
    const legacySchema = `test_legacy_keys_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const legacyDb = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${legacySchema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${legacySchema}`);
      await legacyDb.query(
        `CREATE TABLE ambial_migration (
           name text PRIMARY KEY,
           checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      );
      const migrationsDir = new URL("../migrations/", import.meta.url);
      const files = (await readdir(migrationsDir))
        .filter((file) => file.endsWith(".sql") && file < "0040-")
        .sort();
      for (const file of files) {
        const sql = await readFile(new URL(file, migrationsDir), "utf8");
        await legacyDb.query(sql);
        await legacyDb.query("INSERT INTO ambial_migration (name, checksum) VALUES ($1, $2)", [
          file,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }

      // Seed pre-0040 company, coexisting padded & trimmed personal expenses (genuine legacy hash!),
      // and a legacy padded batch expense approval.
      const founder = await seedUser(legacyDb, "Legacy Padded Owner", "leg-pad");
      const coId = randomUUID();
      await legacyDb.query(
        `INSERT INTO company (id, name, country_code, business_type)
         VALUES ($1, 'Legacy Padded Ltd', 'GB', 'uk-ltd')`,
        [coId],
      );
      await legacyDb.query(
        "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
        [coId, founder],
      );
      await legacyDb.query(
        `INSERT INTO company_expense_category (company_id, id, name, description, group_key, position)
         VALUES ($1, 'office', 'Office', 'Office', 'operating', 0)`,
        [coId],
      );

      const legacyDetailsHash = createHash("sha256")
        .update(
          JSON.stringify({
            supplier: "Legacy Stationer",
            date: "2026-04-01",
            amount: { currency: "GBP", minorUnits: "2500" },
            category: "office",
            categoryName: "Office",
            purpose: "Paper",
            receiptId: null,
          }),
        )
        .digest("hex");
      const paddedPeId = randomUUID();
      const trimmedPeId = randomUUID();
      const singlePaddedPeId = randomUUID();
      await legacyDb.query(
        `INSERT INTO personal_expense (
           id, company_id, paid_by, approval_id, approval_hash, supplier, expense_date,
           currency, minor_units, category, purpose
         ) VALUES
           ($1,$4,$5,' legacy-key ',$6,'Legacy Stationer','2026-04-01','GBP',2500,'office','Paper'),
           ($2,$4,$5,'legacy-key',$6,'Legacy Stationer','2026-04-01','GBP',2500,'office','Paper'),
           ($3,$4,$5,' single-padded ',$6,'Legacy Stationer','2026-04-01','GBP',2500,'office','Paper')`,
        [paddedPeId, trimmedPeId, singlePaddedPeId, coId, founder, legacyDetailsHash],
      );

      const txId = randomUUID();
      const evHash = "hash-legacy-batch-tx";
      const longBatchKey = "l".repeat(129);
      await legacyDb.query(
        `INSERT INTO statement_transaction (
           id, company_id, provider, account, currency, source_id, completed_date,
           row_number, evidence, evidence_hash, source_file_hash, imported_by
         ) VALUES (
           $1, $2, 'revolut', 'Main GBP', 'GBP', 'src-leg-batch', '2026-04-05', 1,
           '{"type":"CARD_PAYMENT","completedDate":"2026-04-05","description":"Cloud","amount":{"currency":"GBP","minorUnits":"-3000"},"paymentAmount":{"currency":"GBP","minorUnits":"-3000"},"originalAmount":{"currency":"GBP","minorUnits":"-3000"},"fee":{"currency":"GBP","minorUnits":"0"},"balance":{"currency":"GBP","minorUnits":"7000"}}'::jsonb,
           $3, 'fh-leg', $4
         )`,
        [txId, coId, evHash, founder],
      );
      const legacyBatchConfirmation = JSON.stringify({
        transactions: [{ transactionId: txId, evidenceHash: evHash }],
        category: "office",
        categoryName: "Office",
        expenseDescription: null,
      });
      await legacyDb.query(
        `INSERT INTO statement_expense_batch_approval (company_id, approved_by, approval_id, confirmation)
         VALUES
           ($1, $2, ' legacy-batch ', $3::jsonb),
           ($1, $2, $4, $3::jsonb)`,
        [coId, founder, legacyBatchConfirmation, longBatchKey],
      );
      await legacyDb.query(
        `INSERT INTO statement_expense (
           transaction_id, company_id, evidence_hash, category, currency, minor_units,
           expense_date, description, approved_by
         ) VALUES ($1, $2, $3, 'office', 'GBP', 3000, '2026-04-05', 'Cloud', $4)`,
        [txId, coId, evHash, founder],
      );

      // Apply migration 0040!
      await migrate(legacyDb);

      const personal = personalExpenseStore(legacyDb);
      const expenses = expenseStore(legacyDb);
      const treatments = bankTreatmentStore(legacyDb);
      const parties = partyStore(legacyDb);
      const bob = await parties.createParty(founder, coId, {
        kind: "director",
        displayName: "Bob Post-Upgrade",
      });

      // H1: Retrying the pre-0040 padded personal expense MUST return the original padded row
      // without double-booking or colliding with the coexisting trimmed row!
      const retriedPadded = await personal.recordPersonalExpense(founder, coId, {
        approvalId: " legacy-key ",
        supplier: "Legacy Stationer",
        date: "2026-04-01",
        amount: { currency: "GBP", minorUnits: "2500" },
        category: "office",
        categoryName: "Office",
        purpose: "Paper",
        receiptId: null,
      });
      const retriedTrimmed = await personal.recordPersonalExpense(founder, coId, {
        approvalId: "legacy-key",
        supplier: "Legacy Stationer",
        date: "2026-04-01",
        amount: { currency: "GBP", minorUnits: "2500" },
        category: "office",
        categoryName: "Office",
        purpose: "Paper",
        receiptId: null,
      });
      expect(retriedPadded.id).toBe(paddedPeId);
      expect(retriedTrimmed.id).toBe(trimmedPeId);
      // Unambiguous single legacy padded key resolves for BOTH exact padded AND canonical trimmed replay!
      const retriedSingleCanonical = await personal.recordPersonalExpense(founder, coId, {
        approvalId: "single-padded",
        supplier: "Legacy Stationer",
        date: "2026-04-01",
        amount: { currency: "GBP", minorUnits: "2500" },
        category: "office",
        categoryName: "Office",
        purpose: "Paper",
        receiptId: null,
      });
      expect(retriedSingleCanonical.id).toBe(singlePaddedPeId);
      // Ambiguous third variant when padded + trimmed already coexist MUST reject with conflict!
      await expect(
        personal.recordPersonalExpense(founder, coId, {
          approvalId: "  legacy-key  ",
          supplier: "Legacy Stationer",
          date: "2026-04-01",
          amount: { currency: "GBP", minorUnits: "2500" },
          category: "office",
          categoryName: "Office",
          purpose: "Paper",
          receiptId: null,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await personal.listPersonalExpenses(founder, coId)).toHaveLength(3);
      // Retrying legacy padded key with a DIFFERENT explicit director MUST reject with conflict!
      await expect(
        personal.recordPersonalExpense(founder, coId, {
          approvalId: " legacy-key ",
          supplier: "Legacy Stationer",
          date: "2026-04-01",
          amount: { currency: "GBP", minorUnits: "2500" },
          category: "office",
          categoryName: "Office",
          purpose: "Paper",
          receiptId: null,
          partyId: bob.id,
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      // H2 & M3: Reverse the legacy batch expense, then replay exact padded key, canonical trimmed
      // equivalent, AND historical 129-char key -> NONE may reactivate the reversed expense!
      await treatments.reverseExpense(founder, coId, {
        transactionId: txId,
        evidenceHash: evHash,
        approvalGeneration: 1,
        reason: "Wrong category",
      });
      for (const replayKey of [" legacy-batch ", "legacy-batch", longBatchKey]) {
        await expenses.recordExpenses(founder, coId, {
          approvalId: replayKey,
          category: "office",
          categoryName: "Office",
          transactions: [{ transactionId: txId, evidenceHash: evHash }],
        });
      }
      const expAfterReplay = await legacyDb.query<{
        active: boolean;
        approval_generation: number;
      }>(
        "SELECT active, approval_generation FROM statement_expense WHERE company_id = $1 AND transaction_id = $2",
        [coId, txId],
      );
      expect(expAfterReplay.rows[0]).toEqual({ active: false, approval_generation: 1 });
      const batchReceipts = await legacyDb.query<{ approval_id: string }>(
        "SELECT approval_id FROM statement_expense_batch_approval WHERE company_id = $1 ORDER BY approval_id",
        [coId],
      );
      expect(batchReceipts.rows).toEqual([
        { approval_id: " legacy-batch " },
        { approval_id: longBatchKey },
      ]);

      // H2: Bank-rule batch submission using a whitespace-equivalent key against a historical
      // padded manual batch approval MUST conflict and NOT reactivate the reversed expense!
      const rules = bankRuleStore(legacyDb);
      const createdRule = await rules.createBankRule(founder, coId, {
        name: "Cloud rule",
        enabled: true,
        autoApprove: false,
        matchField: "description",
        matchOperator: "contains",
        matchValue: "Cloud",
        categoryId: "office",
      });
      for (const equivalentKey of ["legacy-batch", " legacy-batch ", "\u00A0legacy-batch\u2003"]) {
        await expect(
          rules.applyBankRuleBatch(founder, coId, {
            approvalId: equivalentKey,
            items: [
              {
                transactionId: txId,
                evidenceHash: evHash,
                ruleId: createdRule.id,
                category: "office",
                categoryName: "Office",
              },
            ],
          }),
        ).rejects.toMatchObject({ code: "conflict" });
      }
      const expAfterRuleReplay = await legacyDb.query<{
        active: boolean;
        approval_generation: number;
      }>(
        "SELECT active, approval_generation FROM statement_expense WHERE company_id = $1 AND transaction_id = $2",
        [coId, txId],
      );
      expect(expAfterRuleReplay.rows[0]).toEqual({ active: false, approval_generation: 1 });
    } finally {
      await legacyDb.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${legacySchema} CASCADE`);
    }
  }, 15_000);

  it("blocks whitespace-equivalent approval retries from reactivating reversed expenses, loans, payment matches, and deleted opening balances", async () => {
    const owner = await seedUser(db, "Canonical Key Owner", "canonical-key-owner");
    const companies = companyStore(db);
    const statements = statementStore(db);
    const expenses = expenseStore(db);
    const loans = directorLoanStore(db);
    const payments = paymentStore(db);
    const invoices = invoiceStore(db);
    const treatments = bankTreatmentStore(db);
    const openingBalances = openingBalanceStore(db);
    const cats = categoryStore(db);

    const co = await companies.createCompany(owner, "Canonical Keys Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const officeCat = must(
      (await cats.loadCategories(owner, co.id)).items.find((c) => c.id === "office"),
      "office category",
    );
    const csv = makeRevolutCsv([
      {
        date: "2026-06-10",
        id: "ck-exp-1",
        type: "CARD_PAYMENT",
        desc: "Hosting",
        amount: "-30.00",
        balance: "70.00",
      },
      {
        date: "2026-06-11",
        id: "ck-loan-1",
        type: "TOPUP",
        desc: "Director funding",
        amount: "100.00",
        balance: "170.00",
      },
      {
        date: "2026-06-12",
        id: "ck-pay-1",
        type: "TOPUP",
        desc: "Customer payment",
        amount: "200.00",
        balance: "370.00",
      },
    ]);
    const prev = await statements.preview(owner, co.id, csv);
    await statements.confirm(owner, co.id, csv, prev.fileHash);
    const txs = await statements.listTransactions(owner, co.id);
    const tx = (src: string) =>
      must(
        txs.find((r) => r.transactionId === src),
        src,
      );

    // 1. Single bank expense: record -> reverse -> whitespace-equivalent retry MUST conflict.
    const expTx = tx("ck-exp-1");
    const singleExpKey = `single-exp-${randomUUID()}`;
    await expenses.recordExpense(owner, co.id, {
      approvalId: singleExpKey,
      transactionId: expTx.id,
      evidenceHash: expTx.evidenceHash,
      category: officeCat.id,
      categoryName: officeCat.name,
    });
    await treatments.reverseExpense(owner, co.id, {
      transactionId: expTx.id,
      evidenceHash: expTx.evidenceHash,
      approvalGeneration: 1,
      reason: "Reversed single expense",
    });
    await expect(
      expenses.recordExpense(owner, co.id, {
        approvalId: `  ${singleExpKey}\u00A0`,
        transactionId: expTx.id,
        evidenceHash: expTx.evidenceHash,
        category: officeCat.id,
        categoryName: officeCat.name,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const expState = await db.query<{ active: boolean; approval_generation: number }>(
      "SELECT active, approval_generation FROM statement_expense WHERE company_id = $1 AND transaction_id = $2",
      [co.id, expTx.id],
    );
    expect(expState.rows[0]).toEqual({ active: false, approval_generation: 1 });

    // 2. Director-loan advance: record -> reverse -> whitespace-equivalent retry MUST conflict.
    const loanTx = tx("ck-loan-1");
    const loanKey = `loan-adv-${randomUUID()}`;
    await loans.recordDirectorLoan(owner, co.id, {
      approvalId: loanKey,
      transactionId: loanTx.id,
      evidenceHash: loanTx.evidenceHash,
    });
    const loanRecordId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === loanTx.id)
        ?.directorLoanId ?? undefined,
      "loan record id",
    );
    await loans.reverseDirectorLoanAdvance(owner, co.id, {
      transactionId: loanTx.id,
      evidenceHash: loanTx.evidenceHash,
      recordId: loanRecordId,
      reason: "Reversed advance",
    });
    await expect(
      loans.recordDirectorLoan(owner, co.id, {
        approvalId: ` ${loanKey} `,
        transactionId: loanTx.id,
        evidenceHash: loanTx.evidenceHash,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const loanActive = await db.query<{ active: boolean }>(
      "SELECT active FROM director_loan_advance WHERE company_id = $1 AND transaction_id = $2 AND active",
      [co.id, loanTx.id],
    );
    expect(loanActive.rows).toEqual([]);

    // 3. Invoice payment match: record -> reverse -> whitespace-equivalent retry MUST conflict.
    const payTx = tx("ck-pay-1");
    const invTerms = {
      customer: BUYER.name,
      buyer: BUYER,
      description: "Canonical payment test",
      amount: "200.00",
      currency: "GBP" as const,
      issueDate: "2026-06-10",
      dueDate: "2026-07-10",
      seller: SELLER,
      sections: [
        {
          id: "s1",
          title: "Services",
          lines: [{ id: "l1", description: "Work", quantity: "1", rate: "200.00", unit: "day" }],
        },
      ],
    };
    const invDraft = await invoices.createDraft(owner, co.id, invTerms);
    const invIssued = await invoices.issue(owner, co.id, invDraft.id, invDraft.version, invTerms);
    const matchKey = `pay-match-${randomUUID()}`;
    await payments.matchPayment(owner, co.id, {
      approvalId: matchKey,
      transactionId: payTx.id,
      evidenceHash: payTx.evidenceHash,
      invoiceId: invIssued.id,
      invoiceVersion: invIssued.version,
    });
    const matchId = must(
      (await statements.listTransactions(owner, co.id)).find((r) => r.id === payTx.id)
        ?.matchedInvoice?.matchId,
      "match id",
    );
    await payments.reversePaymentMatch(owner, co.id, {
      transactionId: payTx.id,
      evidenceHash: payTx.evidenceHash,
      matchId,
      reason: "Reversed payment match",
    });
    await expect(
      payments.matchPayment(owner, co.id, {
        approvalId: `\u2003${matchKey} `,
        transactionId: payTx.id,
        evidenceHash: payTx.evidenceHash,
        invoiceId: invIssued.id,
        invoiceVersion: invIssued.version,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const matchActive = await db.query(
      "SELECT 1 FROM active_invoice_payment_match WHERE company_id = $1 AND transaction_id = $2",
      [co.id, payTx.id],
    );
    expect(matchActive.rowCount).toBe(0);

    // 4. Deleted wallet opening balance: save -> delete -> whitespace-equivalent retry MUST conflict.
    const walletOpKey = `wallet-op-${randomUUID()}`;
    const savedWallet = await openingBalances.saveOpeningBalance(owner, co.id, {
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: "150.00",
      asOfDate: "2026-06-01",
      operationId: walletOpKey,
    });
    await openingBalances.deleteOpeningBalance(owner, co.id, savedWallet.id, savedWallet.revision);
    await expect(
      openingBalances.saveOpeningBalance(owner, co.id, {
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: "150.00",
        asOfDate: "2026-06-01",
        operationId: ` ${walletOpKey} `,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await openingBalances.loadOpeningBalances(owner, co.id)).balances).toEqual([]);
  });

  it("replays pre-0040 historical category-change confirmations with or without approvalGeneration while requiring it on new changes", async () => {
    const catSchema = `test_legacy_cat_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const catDb = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${catSchema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${catSchema}`);
      await catDb.query(
        `CREATE TABLE ambial_migration (
           name text PRIMARY KEY,
           checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      );
      const migrationsDir = new URL("../migrations/", import.meta.url);
      const files = (await readdir(migrationsDir))
        .filter((file) => file.endsWith(".sql") && file < "0040-")
        .sort();
      for (const file of files) {
        const sql = await readFile(new URL(file, migrationsDir), "utf8");
        await catDb.query(sql);
        await catDb.query("INSERT INTO ambial_migration (name, checksum) VALUES ($1, $2)", [
          file,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }

      const founder = await seedUser(catDb, "Legacy Cat Owner", "leg-cat");
      const coId = randomUUID();
      await catDb.query(
        `INSERT INTO company (id, name, country_code, business_type)
         VALUES ($1, 'Legacy Cat Ltd', 'GB', 'uk-ltd')`,
        [coId],
      );
      await catDb.query(
        "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
        [coId, founder],
      );
      await catDb.query(
        `INSERT INTO company_expense_category (company_id, id, name, description, group_key, position)
         VALUES
           ($1, 'office', 'Office', 'Office', 'operating', 0),
           ($1, 'payroll', 'Payroll', 'Payroll', 'operating', 1),
           ($1, 'travel', 'Travel', 'Travel', 'operating', 2)`,
        [coId],
      );

      const txId = randomUUID();
      const evHash = "hash-leg-cat-tx";
      const longHistKey = "c".repeat(129);
      await catDb.query(
        `INSERT INTO statement_transaction (
           id, company_id, provider, account, currency, source_id, completed_date,
           row_number, evidence, evidence_hash, source_file_hash, imported_by
         ) VALUES (
           $1, $2, 'revolut', 'Main GBP', 'GBP', 'src-leg-cat', '2026-04-05', 1,
           '{"type":"CARD_PAYMENT","completedDate":"2026-04-05","description":"Cloud","amount":{"currency":"GBP","minorUnits":"-3000"},"paymentAmount":{"currency":"GBP","minorUnits":"-3000"},"originalAmount":{"currency":"GBP","minorUnits":"-3000"},"fee":{"currency":"GBP","minorUnits":"0"},"balance":{"currency":"GBP","minorUnits":"7000"}}'::jsonb,
           $3, 'fh-cat', $4
         )`,
        [txId, coId, evHash, founder],
      );
      await catDb.query(
        `INSERT INTO statement_expense (
           transaction_id, company_id, evidence_hash, category, currency, minor_units,
           expense_date, description, approved_by
         ) VALUES ($1, $2, $3, 'office', 'GBP', 3000, '2026-04-05', 'Cloud', $4)`,
        [txId, coId, evHash, founder],
      );
      // Historical pre-0040 confirmation had NO approvalGeneration field and a 129-char key.
      const legacyConfirmation = JSON.stringify({
        transactions: [
          {
            transactionId: txId,
            evidenceHash: evHash,
            category: "office",
            categoryName: "Office",
            categoryRevision: 0,
          },
        ],
        category: "payroll",
        categoryName: "Payroll",
      });
      await catDb.query(
        `INSERT INTO statement_expense_category_approval (company_id, approved_by, approval_id, confirmation)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [coId, founder, longHistKey, legacyConfirmation],
      );
      await catDb.query(
        `INSERT INTO statement_expense_category_change (
           company_id, transaction_id, revision, from_category, from_category_name,
           to_category, to_category_name, changed_by, approval_id
         ) VALUES ($1, $2, 1, 'office', 'Office', 'payroll', 'Payroll', $3, $4)`,
        [coId, txId, founder, longHistKey],
      );

      await migrate(catDb);
      const expenses = expenseStore(catDb);

      // 1. Original historical payload (omitting approvalGeneration) MUST replay idempotently!
      await expenses.changeExpenseCategories(founder, coId, {
        approvalId: longHistKey,
        category: "payroll",
        categoryName: "Payroll",
        transactions: [
          {
            transactionId: txId,
            evidenceHash: evHash,
            category: "office",
            categoryName: "Office",
            categoryRevision: 0,
          } as unknown as {
            transactionId: string;
            evidenceHash: string;
            category: string;
            categoryName: string;
            categoryRevision: number;
            approvalGeneration: number;
          },
        ],
      });

      // 2. Equivalent payload with approvalGeneration: 1 supplied MUST also replay idempotently!
      await expenses.changeExpenseCategories(founder, coId, {
        approvalId: longHistKey,
        category: "payroll",
        categoryName: "Payroll",
        transactions: [
          {
            transactionId: txId,
            evidenceHash: evHash,
            category: "office",
            categoryName: "Office",
            categoryRevision: 0,
            approvalGeneration: 1,
          },
        ],
      });

      // 3. Equivalent payload with wrong approvalGeneration: 2 MUST reject with conflict!
      await expect(
        expenses.changeExpenseCategories(founder, coId, {
          approvalId: longHistKey,
          category: "payroll",
          categoryName: "Payroll",
          transactions: [
            {
              transactionId: txId,
              evidenceHash: evHash,
              category: "office",
              categoryName: "Office",
              categoryRevision: 0,
              approvalGeneration: 2,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      // 4. Genuinely NEW category change omitting approvalGeneration MUST still reject with validation!
      await expect(
        expenses.changeExpenseCategories(founder, coId, {
          approvalId: randomUUID(),
          category: "travel",
          categoryName: "Travel",
          transactions: [
            {
              transactionId: txId,
              evidenceHash: evHash,
              category: "payroll",
              categoryName: "Payroll",
              categoryRevision: 1,
            } as unknown as {
              transactionId: string;
              evidenceHash: string;
              category: string;
              categoryName: string;
              categoryRevision: number;
              approvalGeneration: number;
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "validation" });

      // 5. Newly created 129-character category confirmation with approvalGeneration: 1 MUST succeed!
      const newLongKey = "n".repeat(129);
      await expenses.changeExpenseCategories(founder, coId, {
        approvalId: newLongKey,
        category: "travel",
        categoryName: "Travel",
        transactions: [
          {
            transactionId: txId,
            evidenceHash: evHash,
            category: "payroll",
            categoryName: "Payroll",
            categoryRevision: 1,
            approvalGeneration: 1,
          },
        ],
      });
      const currentCat = await catDb.query<{ category: string; category_revision: number }>(
        "SELECT category, category_revision FROM current_statement_expense WHERE company_id = $1 AND transaction_id = $2",
        [coId, txId],
      );
      expect(currentCat.rows[0]).toEqual({ category: "travel", category_revision: 2 });
    } finally {
      await catDb.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${catSchema} CASCADE`);
    }
  });

  it("replays padded bank-rule retries against a canonical bank-rule receipt even when a pre-0040 padded manual receipt coexists", async () => {
    const coexistSchema = `test_coexist_br_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const coexistDb = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${coexistSchema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${coexistSchema}`);
      await coexistDb.query(
        `CREATE TABLE ambial_migration (
           name text PRIMARY KEY,
           checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      );
      const migrationsDir = new URL("../migrations/", import.meta.url);
      const files = (await readdir(migrationsDir))
        .filter((file) => file.endsWith(".sql") && file < "0040-")
        .sort();
      for (const file of files) {
        const sql = await readFile(new URL(file, migrationsDir), "utf8");
        await coexistDb.query(sql);
        await coexistDb.query("INSERT INTO ambial_migration (name, checksum) VALUES ($1, $2)", [
          file,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }

      const founder = await seedUser(coexistDb, "Coexist Owner", "coexist-br");
      const coId = randomUUID();
      await coexistDb.query(
        `INSERT INTO company (id, name, country_code, business_type)
         VALUES ($1, 'Coexist BR Ltd', 'GB', 'uk-ltd')`,
        [coId],
      );
      await coexistDb.query(
        "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
        [coId, founder],
      );
      await coexistDb.query(
        `INSERT INTO company_expense_category (company_id, id, name, description, group_key, position)
         VALUES ($1, 'office', 'Office', 'Office', 'operating', 0)`,
        [coId],
      );
      const txManual = randomUUID();
      const txRule = randomUUID();
      const ruleId = randomUUID();
      await coexistDb.query(
        `INSERT INTO statement_transaction (
           id, company_id, provider, account, currency, source_id, completed_date,
           row_number, evidence, evidence_hash, source_file_hash, imported_by
         ) VALUES
           ($1, $3, 'revolut', 'Main GBP', 'GBP', 'src-m', '2026-04-05', 1, '{}'::jsonb, 'hash-m', 'fh-m', $4),
           ($2, $3, 'revolut', 'Main GBP', 'GBP', 'src-r', '2026-04-06', 2, '{}'::jsonb, 'hash-r', 'fh-r', $4)`,
        [txManual, txRule, coId, founder],
      );
      const manualConfirmation = JSON.stringify({
        transactions: [{ transactionId: txManual, evidenceHash: "hash-m" }],
        category: "office",
        categoryName: "Office",
        expenseDescription: null,
      });
      const bankRuleConfirmation = JSON.stringify({
        kind: "bank-rule-batch",
        items: [
          {
            transactionId: txRule,
            evidenceHash: "hash-r",
            ruleId,
            category: "office",
            categoryName: "Office",
            expenseDescription: null,
          },
        ],
      });
      await coexistDb.query(
        `INSERT INTO statement_expense_batch_approval (company_id, approved_by, approval_id, confirmation)
         VALUES
           ($1, $2, ' legacy-batch ', $3::jsonb),
           ($1, $2, 'legacy-batch', $4::jsonb)`,
        [coId, founder, manualConfirmation, bankRuleConfirmation],
      );

      await migrate(coexistDb);
      const rules = bankRuleStore(coexistDb);
      const expenses = expenseStore(coexistDb);

      // Bank-rule retry with padded OR trimmed key MUST match the canonical bank-rule receipt cleanly!
      expect(
        await rules.applyBankRuleBatch(founder, coId, {
          approvalId: " legacy-batch ",
          items: [
            {
              transactionId: txRule,
              evidenceHash: "hash-r",
              ruleId,
              category: "office",
              categoryName: "Office",
            },
          ],
        }),
      ).toEqual({ recordedCount: 1 });
      expect(
        await rules.applyBankRuleBatch(founder, coId, {
          approvalId: "legacy-batch",
          items: [
            {
              transactionId: txRule,
              evidenceHash: "hash-r",
              ruleId,
              category: "office",
              categoryName: "Office",
            },
          ],
        }),
      ).toEqual({ recordedCount: 1 });

      // Manual retry with exact padded key STILL matches the manual receipt cleanly!
      await expenses.recordExpenses(founder, coId, {
        approvalId: " legacy-batch ",
        category: "office",
        categoryName: "Office",
        transactions: [{ transactionId: txManual, evidenceHash: "hash-m" }],
      });
    } finally {
      await coexistDb.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${coexistSchema} CASCADE`);
    }
  });
});
