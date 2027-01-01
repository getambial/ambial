import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { ukVatRates } from "@ambial/countries/gb";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toInvoiceLineTax } from "../lib/vat";
import { migrate } from "../scripts/migrate.mjs";
import { categoryStore } from "./categories/store";
import { companyCapabilitiesStore } from "./company-capabilities";
import { companyStore } from "./company-store";
import { directorLoanStore } from "./director-loans/store";
import { expenseStore } from "./expenses/store";
import { statementStore } from "./imports/statement-store";
import { invoiceStore } from "./invoice-store";
import { openingBalanceStore } from "./opening-balances/store";
import { personalExpenseStore } from "./personal-expenses/store";
import { bankTreatmentStore } from "./treatments/store";
import { vatReturnStore } from "./vat-return/store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

const ukSeller = {
  name: "Capability Test Ltd",
  email: "billing@example.test",
  addressLine1: "1 High Street",
  addressLine2: "",
  city: "London",
  postalCode: "SW1A 1AA",
  country: "United Kingdom",
};

const ukBuyer = {
  id: "buyer-1",
  name: "Client Co",
  email: "ap@client.test",
  addressLine1: "2 Market Road",
  addressLine2: "",
  city: "Manchester",
  postalCode: "M1 1AE",
  country: "United Kingdom",
};

function revolutCsv(
  rows: Array<{
    date: string;
    id: string;
    type: string;
    description: string;
    amount: string;
    balance: string;
  }>,
) {
  const header = [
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
  ].join(",");
  return [
    header,
    ...rows.map((r) =>
      [
        r.date,
        r.id,
        r.type,
        "COMPLETED",
        `"${r.description}"`,
        "",
        '"Main GBP"',
        "GBP",
        r.amount,
        r.amount,
        "GBP",
        r.amount,
        "0.00",
        "GBP",
        r.balance,
        "",
      ].join(","),
    ),
  ].join("\n");
}

function taxedInvoiceTerms(issueDate: string, description: string) {
  return {
    customer: ukBuyer.name,
    buyer: ukBuyer,
    seller: ukSeller,
    description,
    amount: "0.00",
    currency: "GBP" as const,
    issueDate,
    dueDate: issueDate,
    sections: [
      {
        id: "s1",
        title: "Services",
        lines: [
          {
            id: "l1",
            description,
            quantity: "1",
            unit: "item",
            rate: "100.00",
            tax: toInvoiceLineTax(ukVatRates.standard20),
          },
        ],
      },
    ],
  };
}

describe.skipIf(!databaseUrl)("Company capabilities, report access, and VAT enforcement", () => {
  const schema = `cap_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const companies = companyStore(database);
  const capabilities = companyCapabilitiesStore(database);
  const settings = categoryStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const personal = personalExpenseStore(database);
  const invoices = invoiceStore(database);
  const loans = directorLoanStore(database);
  const openings = openingBalanceStore(database);
  const treatments = bankTreatmentStore(database);
  const vatReturns = vatReturnStore(database, async () => []);

  const owner = randomUUID();
  const outsider = randomUUID();

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $5, $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [owner, "Owner", "cap-owner@example.test", outsider, "Outsider", "cap-outsider@example.test"],
    );
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it("gates VAT return and director loan reports across Ltd, Sole Trader, unconfirmed profiles, and non-members", async () => {
    const ltd = await companies.createCompany(owner, "UK Ltd Co", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const soleTrader = await companies.createCompany(owner, "UK Sole Trader", {
      countryCode: "GB",
      businessType: "uk-sole-trader",
    });
    const unconfirmed = await companies.createCompany(owner, "Unconfirmed Co");

    // Unregistered Ltd has hidden VAT return (404) and active Director loans.
    const ltdCaps = await capabilities.loadCapabilities(owner, ltd.id);
    expect(ltdCaps?.vat.report).toEqual({ status: "hidden", reason: "not-enabled" });
    expect(ltdCaps?.directorLoans.report).toEqual({ status: "active" });
    await expect(
      vatReturns.loadUkVatReturn(owner, ltd.id, { from: "2026-04-01", to: "2026-06-30" }),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(loans.loadDirectorLoanReport(owner, ltd.id, "2026-06-30")).resolves.toEqual({
      totals: [],
      entries: [],
    });

    // Sole Trader hides both VAT return (unregistered) and Director loans (not supported).
    const stCaps = await capabilities.loadCapabilities(owner, soleTrader.id);
    expect(stCaps?.directorLoans.report).toEqual({
      status: "hidden",
      reason: "not-supported-by-entity",
    });
    expect(stCaps?.vat.report).toEqual({ status: "hidden", reason: "not-enabled" });
    await expect(
      loans.loadDirectorLoanReport(owner, soleTrader.id, "2026-06-30"),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      vatReturns.loadUkVatReturn(owner, soleTrader.id, { from: "2026-04-01", to: "2026-06-30" }),
    ).rejects.toMatchObject({ code: "not-found" });

    // Unconfirmed company without history hides both reports.
    const unconfirmedCaps = await capabilities.loadCapabilities(owner, unconfirmed.id);
    expect(unconfirmedCaps?.directorLoans.report).toEqual({
      status: "hidden",
      reason: "profile-unconfirmed",
    });
    await expect(
      loans.loadDirectorLoanReport(owner, unconfirmed.id, "2026-06-30"),
    ).rejects.toMatchObject({ code: "not-found" });

    // Non-member receives null capabilities and not-found on reports.
    expect(await capabilities.loadCapabilities(outsider, ltd.id)).toBeNull();
    await expect(
      loans.loadDirectorLoanReport(outsider, ltd.id, "2026-06-30"),
    ).rejects.toMatchObject({ code: "not-found" });

    // Persisted owner membership resolves role = "owner" with permitted write actions.
    expect(ltdCaps?.role).toBe("owner");
    expect(stCaps?.role).toBe("owner");
    expect(stCaps?.ownerEquity.create).toEqual({ status: "allowed" });
  });

  it("enforces VAT registration and effectiveFrom on expenses, personal expenses, bulk batches, and invoice issue while preserving historical VAT return and idempotent retries", async () => {
    const company = await companies.createCompany(owner, "VAT Policy Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const cats = (await settings.loadCategories(owner, company.id)).items.filter(
      (c) => !c.archived,
    );
    const cat = cats[0];
    if (!cat) throw new Error("Expected default category");

    const csv = revolutCsv([
      {
        date: "2026-04-15",
        id: "vat-tx-after",
        type: "CARD_PAYMENT",
        description: "HOSTING APRIL",
        amount: "-120.00",
        balance: "880.00",
      },
      {
        date: "2026-03-15",
        id: "vat-tx-before",
        type: "CARD_PAYMENT",
        description: "HOSTING MARCH",
        amount: "-60.00",
        balance: "1000.00",
      },
    ]);
    const preview = await statements.preview(owner, company.id, csv);
    await statements.confirm(owner, company.id, csv, preview.fileHash);
    const txs = await statements.listTransactions(owner, company.id);
    const txBefore = txs.find((t) => t.transactionId === "vat-tx-before");
    const txAfter = txs.find((t) => t.transactionId === "vat-tx-after");
    if (!txBefore || !txAfter) throw new Error("Expected imported transactions");

    // 1. Unregistered company cannot record VAT on manual expense, personal expense, or invoice draft.
    await expect(
      expenses.recordExpense(owner, company.id, {
        approvalId: randomUUID(),
        transactionId: txAfter.id,
        evidenceHash: txAfter.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      personal.recordPersonalExpense(owner, company.id, {
        approvalId: randomUUID(),
        supplier: "Software Vendor",
        date: "2026-04-15",
        amount: { currency: "GBP", minorUnits: "2400" },
        category: cat.id,
        categoryName: cat.name,
        purpose: "Licence",
        receiptId: null,
        vatRateId: ukVatRates.standard20.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      invoices.createDraft(owner, company.id, taxedInvoiceTerms("2026-04-15", "Unregistered sale")),
    ).rejects.toMatchObject({ code: "validation" });

    // 2. Register VAT from 2026-04-01: pre-registration dates are still rejected (including mixed-date bulk batches).
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    });

    await expect(
      expenses.recordExpense(owner, company.id, {
        approvalId: randomUUID(),
        transactionId: txBefore.id,
        evidenceHash: txBefore.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      expenses.recordExpenses(owner, company.id, {
        approvalId: randomUUID(),
        category: cat.id,
        categoryName: cat.name,
        vatRateId: ukVatRates.standard20.id,
        transactions: [
          { transactionId: txBefore.id, evidenceHash: txBefore.evidenceHash },
          { transactionId: txAfter.id, evidenceHash: txAfter.evidenceHash },
        ],
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      personal.recordPersonalExpense(owner, company.id, {
        approvalId: randomUUID(),
        supplier: "Pre-VAT Supplier",
        date: "2026-03-20",
        amount: { currency: "GBP", minorUnits: "1200" },
        category: cat.id,
        categoryName: cat.name,
        purpose: "Early spend",
        receiptId: null,
        vatRateId: ukVatRates.standard20.id,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      invoices.createDraft(owner, company.id, taxedInvoiceTerms("2026-03-20", "Pre-VAT sale")),
    ).rejects.toMatchObject({ code: "validation" });

    // 3. Create two taxed drafts on 2026-04-15: issue one, leave the other unissued.
    const draftToIssue = await invoices.createDraft(
      owner,
      company.id,
      taxedInvoiceTerms("2026-04-15", "Issued VAT sale"),
    );
    const draftLeftUnissued = await invoices.createDraft(
      owner,
      company.id,
      taxedInvoiceTerms("2026-04-16", "Unissued VAT draft"),
    );

    // Unissued drafts alone do NOT create booked VAT history once VAT is disabled.
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: false, effectiveFrom: null },
    });
    const capsOnlyDrafts = await capabilities.loadCapabilities(owner, company.id);
    expect(capsOnlyDrafts?.vat.report).toEqual({ status: "hidden", reason: "not-enabled" });

    // Issuing a taxed draft after VAT registration was disabled must be rejected!
    await expect(
      invoices.issue(
        owner,
        company.id,
        draftLeftUnissued.id,
        draftLeftUnissued.version,
        draftLeftUnissued.invoice,
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Re-enable VAT, issue draftToIssue, then disable VAT again:
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    });
    const issued = await invoices.issue(
      owner,
      company.id,
      draftToIssue.id,
      draftToIssue.version,
      draftToIssue.invoice,
    );
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: false, effectiveFrom: null },
    });

    // Idempotent retry of ALREADY-issued taxed invoice succeeds even after VAT deregistration!
    const retried = await invoices.issue(
      owner,
      company.id,
      draftToIssue.id,
      draftToIssue.version,
      draftToIssue.invoice,
    );
    expect(retried.number).toBe(issued.number);

    // Booked VAT invoice moves VAT return into read-only historical access (still loadable!).
    const historicalCaps = await capabilities.loadCapabilities(owner, company.id);
    expect(historicalCaps?.vat.record).toEqual({ status: "hidden", reason: "not-enabled" });
    expect(historicalCaps?.vat.report).toEqual({ status: "historical", reason: "not-enabled" });
    const historicalReturn = await vatReturns.loadUkVatReturn(owner, company.id, {
      from: "2026-04-01",
      to: "2026-06-30",
    });
    expect(historicalReturn.boxes.box1VatDueSales.minorUnits).toBe("2000");
  });

  it("preserves VAT audit history when a reversed VAT expense is reapproved without VAT after deregistration", async () => {
    const company = await companies.createCompany(owner, "Reversal VAT History Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-01-01" },
    });
    const cat = (await settings.loadCategories(owner, company.id)).items.find((c) => !c.archived);
    if (!cat) throw new Error("Expected default category");

    const csv = revolutCsv([
      {
        date: "2026-04-10",
        id: "rev-vat-tx-1",
        type: "CARD_PAYMENT",
        description: "CLOUD HOSTING",
        amount: "-120.00",
        balance: "880.00",
      },
    ]);
    const preview = await statements.preview(owner, company.id, csv);
    await statements.confirm(owner, company.id, csv, preview.fileHash);
    const tx = (await statements.listTransactions(owner, company.id))[0];
    if (!tx) throw new Error("Expected imported transaction");

    // 1. Approve £120 expense with 20% VAT (£100 net + £20 VAT).
    await expenses.recordExpense(owner, company.id, {
      approvalId: randomUUID(),
      transactionId: tx.id,
      evidenceHash: tx.evidenceHash,
      category: cat.id,
      categoryName: cat.name,
      vatRateId: ukVatRates.standard20.id,
    });

    // 2. Reverse the VAT-bearing expense.
    await treatments.reverseExpense(owner, company.id, {
      transactionId: tx.id,
      evidenceHash: tx.evidenceHash,
      approvalGeneration: 1,
      reason: "Entered with wrong VAT rate",
    });

    // 3. Deregister VAT and reapprove the same transaction without VAT.
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: false, effectiveFrom: null },
    });
    await expenses.recordExpense(owner, company.id, {
      approvalId: randomUUID(),
      transactionId: tx.id,
      evidenceHash: tx.evidenceHash,
      category: cat.id,
      categoryName: cat.name,
    });

    // 4. Immutable reversal snapshot still holds the original VAT breakdown, keeping VAT report historical.
    const revRow = await database.query<{
      vat_rate_id: string | null;
      net_minor_units: string | null;
      vat_minor_units: string | null;
      reverse_charge_vat_minor_units: string | null;
    }>(
      `SELECT vat_rate_id, net_minor_units, vat_minor_units, reverse_charge_vat_minor_units
       FROM statement_expense_reversal
       WHERE company_id = $1 AND transaction_id = $2`,
      [company.id, tx.id],
    );
    expect(revRow.rows[0]).toEqual({
      vat_rate_id: ukVatRates.standard20.id,
      net_minor_units: "10000",
      vat_minor_units: "2000",
      reverse_charge_vat_minor_units: "0",
    });

    const caps = await capabilities.loadCapabilities(owner, company.id);
    expect(caps?.vat.report).toEqual({ status: "historical", reason: "not-enabled" });
  });

  it("supports idempotent taxed createDraft retry after deregistration, rejects taxed saveDraft, and allows stripping VAT to save", async () => {
    const company = await companies.createCompany(owner, "Draft Retry VAT Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    });

    const draftId = randomUUID();
    const terms = taxedInvoiceTerms("2026-04-15", "Retained VAT draft");
    const created = await invoices.createDraft(owner, company.id, terms, draftId);

    // Deregister VAT after the draft was created.
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: false, effectiveFrom: null },
    });

    // Identical retry of createDraft with the same draftId succeeds idempotently.
    const retried = await invoices.createDraft(owner, company.id, terms, draftId);
    expect(retried.id).toBe(created.id);
    expect(retried.version).toBe(created.version);

    // Saving the draft while it still has VAT lines is rejected.
    await expect(
      invoices.saveDraft(owner, company.id, created.id, created.version, {
        ...created.invoice,
        description: "Updated taxed draft",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Removing VAT from all lines allows saving and issuing the draft cleanly.
    const untaxed = {
      ...created.invoice,
      sections: created.invoice.sections?.map((section) => ({
        ...section,
        lines: section.lines.map(({ tax: _removed, ...rest }) => rest),
      })),
    };
    const saved = await invoices.saveDraft(owner, company.id, created.id, created.version, untaxed);
    expect(saved.invoice.sections?.[0]?.lines[0]?.tax).toBeUndefined();
    const issued = await invoices.issue(owner, company.id, saved.id, saved.version, saved.invoice);
    expect(issued.number).toBeTruthy();
  });

  it("acquires company lock before invoice lock in saveDraft under controlled transaction interleaving", async () => {
    const company = await companies.createCompany(owner, "Concurrent VAT Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    await settings.saveCompanySettings(owner, company.id, {
      vatSettings: { registered: true, effectiveFrom: "2026-04-01" },
    });
    const draft = await invoices.createDraft(
      owner,
      company.id,
      taxedInvoiceTerms("2026-04-15", "Interleaved save draft"),
    );

    const holder = await database.connect();
    try {
      await holder.query("BEGIN");
      const holderPid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]?.pid;
      if (!holderPid) throw new Error("Expected PostgreSQL backend PID");
      await holder.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [company.id]);

      // Start saveDraft while holder owns company FOR UPDATE.
      const savePromise = invoices.saveDraft(owner, company.id, draft.id, draft.version, {
        ...draft.invoice,
        description: "Edited during deregistration",
      });
      // Prevent unhandled rejection while waiting on the lock check.
      const settledSave = savePromise.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason }),
      );

      // Deterministically wait until PostgreSQL reports saveDraft is blocked by holderPid,
      // then verify invoice row is STILL unlocked (proving company FOR SHARE precedes invoice FOR UPDATE).
      let blockedByHolder = false;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const waiters = await admin.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE pid <> $1 AND $1 = ANY(pg_blocking_pids(pid))",
          [holderPid],
        );
        if (waiters.rows.length > 0) {
          blockedByHolder = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blockedByHolder).toBe(true);
      const invoiceLock = await holder.query<{ id: string }>(
        "SELECT id FROM invoice WHERE company_id = $1 AND id = $2 FOR UPDATE NOWAIT",
        [company.id, draft.id],
      );
      expect(invoiceLock.rows).toHaveLength(1);

      await holder.query(
        "UPDATE company SET vat_registered = false, vat_effective_from = NULL WHERE id = $1",
        [company.id],
      );
      await holder.query("COMMIT");

      const outcome = await settledSave;
      expect(outcome.status).toBe("rejected");
      if (outcome.status === "rejected") {
        expect(outcome.reason).toMatchObject({ code: "validation" });
      }
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  });

  it("backfills recoverable legacy reversal VAT snapshots on upgrade to 0036 and re-enables immutability", async () => {
    const upgradeSchema = `cap_upgrade_${randomUUID().replaceAll("-", "")}`;
    const upgradeDb = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${upgradeSchema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${upgradeSchema}`);
      await upgradeDb.query(
        "CREATE TABLE ambial_migration(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      );
      const directory = new URL("../migrations/", import.meta.url);
      for (const name of (await readdir(directory))
        .filter((file) => file.endsWith(".sql") && file < "0036")
        .sort()) {
        const sql = await readFile(new URL(name, directory), "utf8");
        await upgradeDb.query(sql);
        await upgradeDb.query("INSERT INTO ambial_migration(name, checksum) VALUES ($1, $2)", [
          name,
          createHash("sha256").update(sql).digest("hex"),
        ]);
      }

      const upgradeUser = randomUUID();
      await upgradeDb.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [upgradeUser, "Legacy Owner", "legacy-0036@example.test"],
      );
      const upgradeSettings = categoryStore(upgradeDb);
      const upgradeExpenses = expenseStore(upgradeDb);
      const upgradeCaps = companyCapabilitiesStore(upgradeDb);

      const legacyCompanyId = randomUUID();
      await upgradeDb.query(
        `INSERT INTO company (id, name, country_code, business_type, vat_registered, vat_effective_from)
         VALUES ($1, 'Pre-0036 Ltd', 'GB', 'limited-company', true, '2026-01-01')`,
        [legacyCompanyId],
      );
      await upgradeDb.query(
        "INSERT INTO company_member (company_id, user_id, role) VALUES ($1, $2, 'owner')",
        [legacyCompanyId, upgradeUser],
      );
      const cat = (await upgradeSettings.loadCategories(upgradeUser, legacyCompanyId)).items.find(
        (c) => !c.archived,
      );
      if (!cat) throw new Error("Expected default category");

      const legacyTxId = randomUUID();
      const legacyEvidenceObj = {
        account: "GBP wallet",
        transactionId: "legacy-vat-tx",
        type: "CARD_PAYMENT",
        completedDate: "2026-04-10",
        description: "LEGACY HOSTING",
        reference: "",
        amount: { currency: "GBP", minorUnits: "-12000" },
        paymentAmount: { currency: "GBP", minorUnits: "-12000" },
        originalAmount: { currency: "GBP", minorUnits: "-12000" },
        fee: { currency: "GBP", minorUnits: "0" },
        balance: { currency: "GBP", minorUnits: "88000" },
        exchangeRate: null,
      };
      const legacyEvidenceHash = createHash("sha256")
        .update(JSON.stringify(legacyEvidenceObj))
        .digest("hex");
      await upgradeDb.query(
        `INSERT INTO statement_transaction (
           id, company_id, provider, account, currency, source_id, completed_date,
           row_number, evidence, evidence_hash, source_file_hash, imported_by
         ) VALUES ($1,$2,'revolut','GBP wallet','GBP','legacy-vat-tx','2026-04-10'::date,2,$3::jsonb,$4,'legacy-file',$5)`,
        [
          legacyTxId,
          legacyCompanyId,
          JSON.stringify({ rowNumber: 2, ...legacyEvidenceObj }),
          legacyEvidenceHash,
          upgradeUser,
        ],
      );
      const tx = { id: legacyTxId, evidenceHash: legacyEvidenceHash };

      // Simulate a pre-0036 VAT-bearing expense that was reversed before 0036/0039 columns existed.
      const approvedAt = new Date("2026-04-10T12:00:00.000Z");
      await upgradeDb.query(
        `INSERT INTO statement_expense (
           company_id, transaction_id, category, evidence_hash,
           currency, minor_units, expense_date, description, vat_rate_id, net_minor_units,
           vat_minor_units, reverse_charge_vat_minor_units, approved_by, approved_at, active
         ) VALUES ($1,$2,$3,$4,'GBP',12000,'2026-04-10','LEGACY HOSTING',$5,10000,2000,0,$6,$7,false)`,
        [
          legacyCompanyId,
          tx.id,
          cat.id,
          tx.evidenceHash,
          ukVatRates.standard20.id,
          upgradeUser,
          approvedAt,
        ],
      );
      await upgradeDb.query(
        `INSERT INTO statement_expense_reversal (
           id, company_id, transaction_id, previous_category, previous_category_name,
           previous_description, evidence_hash, currency, minor_units, expense_date,
           originally_approved_by, originally_approved_at, reason, reversed_by
         ) VALUES ($1,$2,$3,$4,$5,NULL,$6,'GBP',12000,'2026-04-10',$7,$8,'Legacy reversal',$7)`,
        [
          randomUUID(),
          legacyCompanyId,
          tx.id,
          cat.id,
          cat.name,
          tx.evidenceHash,
          upgradeUser,
          approvedAt,
        ],
      );

      // Apply migrations 0036..latest and verify backfill + re-enabled immutability trigger.
      await migrate(upgradeDb);

      const backfilled = await upgradeDb.query<{
        vat_rate_id: string | null;
        vat_rate_code: string | null;
        vat_treatment: string | null;
        vat_recoverable: boolean | null;
        net_minor_units: string | null;
        vat_minor_units: string | null;
        reverse_charge_vat_minor_units: string | null;
      }>(
        `SELECT vat_rate_id, vat_rate_code, vat_treatment, vat_recoverable,
                net_minor_units, vat_minor_units, reverse_charge_vat_minor_units
         FROM statement_expense_reversal
         WHERE company_id = $1 AND transaction_id = $2`,
        [legacyCompanyId, tx.id],
      );
      expect(backfilled.rows[0]).toEqual({
        vat_rate_id: ukVatRates.standard20.id,
        vat_rate_code: ukVatRates.standard20.code,
        vat_treatment: ukVatRates.standard20.treatment,
        vat_recoverable: ukVatRates.standard20.recoverable,
        net_minor_units: "10000",
        vat_minor_units: "2000",
        reverse_charge_vat_minor_units: "0",
      });

      await expect(
        upgradeDb.query(
          "UPDATE statement_expense_reversal SET reason = 'Tamper' WHERE company_id = $1",
          [legacyCompanyId],
        ),
      ).rejects.toThrow(/immutable/i);

      // Deregister VAT and reapprove without VAT -> historical VAT report access stays intact!
      await upgradeSettings.saveCompanySettings(upgradeUser, legacyCompanyId, {
        vatSettings: { registered: false, effectiveFrom: null },
      });
      await upgradeExpenses.recordExpense(upgradeUser, legacyCompanyId, {
        approvalId: randomUUID(),
        transactionId: tx.id,
        evidenceHash: tx.evidenceHash,
        category: cat.id,
        categoryName: cat.name,
      });

      const capsAfterReapprove = await upgradeCaps.loadCapabilities(upgradeUser, legacyCompanyId);
      expect(capsAfterReapprove?.vat.report).toEqual({
        status: "historical",
        reason: "not-enabled",
      });
    } finally {
      await upgradeDb.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${upgradeSchema} CASCADE`);
    }
  });

  it("preserves historical director loan report access for fully repaid loans (zero balance) and blocks deleting opening balances on unconfirmed profiles", async () => {
    const company = await companies.createCompany(owner, "Repaid Loan Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const csv = revolutCsv([
      {
        date: "2026-04-05",
        id: "dl-advance-1",
        type: "TOPUP",
        description: "OWNER ADVANCE",
        amount: "500.00",
        balance: "500.00",
      },
      {
        date: "2026-04-20",
        id: "dl-repay-1",
        type: "TRANSFER",
        description: "OWNER REPAYMENT",
        amount: "-500.00",
        balance: "0.00",
      },
    ]);
    const preview = await statements.preview(owner, company.id, csv);
    await statements.confirm(owner, company.id, csv, preview.fileHash);
    const txs = await statements.listTransactions(owner, company.id);
    const advTx = txs.find((t) => t.transactionId === "dl-advance-1");
    const repayTx = txs.find((t) => t.transactionId === "dl-repay-1");
    if (!advTx || !repayTx) throw new Error("Expected advance and repayment transactions");

    await loans.recordDirectorLoan(owner, company.id, {
      transactionId: advTx.id,
      evidenceHash: advTx.evidenceHash,
      approvalId: randomUUID(),
    });
    const repayPreview = await loans.previewDirectorLoanRepayment(owner, company.id, {
      transactionId: repayTx.id,
      evidenceHash: repayTx.evidenceHash,
    });
    await loans.recordDirectorLoanRepayment(owner, company.id, {
      transactionId: repayTx.id,
      evidenceHash: repayTx.evidenceHash,
      expectedBefore: { currency: "GBP", minorUnits: "50000" },
      partyId: repayPreview.partyId,
      previewToken: repayPreview.previewToken,
    });

    // Clear profile to simulate legacy unconfirmed company with a fully repaid (zero-balance) loan.
    await database.query(
      "UPDATE company SET country_code = NULL, business_type = NULL WHERE id = $1",
      [company.id],
    );

    const repaidCaps = await capabilities.loadCapabilities(owner, company.id);
    expect(repaidCaps?.directorLoans.create).toEqual({
      status: "disabled",
      reason: "profile-unconfirmed",
    });
    expect(repaidCaps?.directorLoans.report).toEqual({
      status: "historical",
      reason: "profile-unconfirmed",
    });
    const repaidReport = await loans.loadDirectorLoanReport(owner, company.id, "2026-06-30");
    expect(repaidReport.totals[0]?.owed.minorUnits).toBe("0");
    expect(repaidReport.entries).toHaveLength(2);

    // Opening-balance-only company also keeps historical access AND blocks deleting the opening balance.
    const legacy = await companies.createCompany(owner, "Legacy Opening Ltd", {
      countryCode: "GB",
      businessType: "uk-ltd",
    });
    const savedOpening = await openings.saveOpeningBalance(owner, legacy.id, {
      accountKind: "director-loan",
      currency: "GBP",
      amount: "500.00",
      asOfDate: "2026-01-01",
      operationId: randomUUID(),
    });
    await database.query(
      "UPDATE company SET country_code = NULL, business_type = NULL WHERE id = $1",
      [legacy.id],
    );

    const openingCaps = await capabilities.loadCapabilities(owner, legacy.id);
    expect(openingCaps?.directorLoans.report).toEqual({
      status: "historical",
      reason: "profile-unconfirmed",
    });
    await expect(
      openings.deleteOpeningBalance(owner, legacy.id, savedOpening.id, savedOpening.revision),
    ).rejects.toMatchObject({ code: "validation" });
    const openingReport = await loans.loadDirectorLoanReport(owner, legacy.id, "2026-06-30");
    expect(openingReport.totals[0]?.owed.minorUnits).toBe("50000");
  });
});
