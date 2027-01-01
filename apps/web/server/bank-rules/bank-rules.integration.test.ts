import { randomUUID } from "node:crypto";
import { createMoney } from "@ambial/core/money";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../scripts/migrate.mjs";
import { ingestBankTransactions } from "../bank-sync/ingest";
import { companyStore } from "../company-store";
import { expenseStore } from "../expenses/store";
import { statementStore } from "../imports/statement-store";
import { bankTreatmentStore } from "../treatments/store";
import { BankRuleError, bankRuleStore } from "./store";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

function requireItem<T>(item: T | undefined, label: string): T {
  if (item === undefined) throw new Error(`Expected ${label}`);
  return item;
}

function revolutCsv(
  rows: Array<{
    date: string;
    id: string;
    type: string;
    description: string;
    reference?: string;
    account?: string;
    currency?: string;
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
  const lines = rows.map((r) => {
    const cur = r.currency ?? "GBP";
    const acct = r.account ?? "Main GBP";
    return [
      r.date,
      r.id,
      r.type,
      "COMPLETED",
      `"${r.description}"`,
      `"${r.reference ?? ""}"`,
      `"${acct}"`,
      cur,
      r.amount,
      r.amount,
      cur,
      r.amount,
      "0.00",
      cur,
      r.balance,
      "",
    ].join(",");
  });
  return [header, ...lines].join("\n");
}

describe.skipIf(!databaseUrl)("Bank rules persistence, batch apply, and auto-approve", () => {
  const schema = `bank_rules_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const database = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const rules = bankRuleStore(database);
  const statements = statementStore(database);
  const expenses = expenseStore(database);
  const treatments = bankTreatmentStore(database);

  const owner = randomUUID();
  const outsider = randomUUID();
  let companyId: string;
  let otherCompanyId: string;
  let subsCatId: string;
  let subsCatName: string;
  let travelCatId: string;
  let travelCatName: string;
  let officeCatId: string;
  let officeCatName: string;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(database);
    await database.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ($4, $2, $5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [owner, "Founder", "rules-owner@example.test", outsider, "rules-outsider@example.test"],
    );
    const companies = companyStore(database);
    companyId = (await companies.createCompany(owner, "Rules Co Ltd")).id;
    otherCompanyId = (await companies.createCompany(owner, "Other Rules Ltd")).id;

    // Enable UK VAT registration effective 2026-01-01 on companyId.
    await database.query(
      `UPDATE company
       SET country_code = 'GB', business_type = 'uk-ltd',
           vat_registered = true, vat_effective_from = '2026-01-01'
       WHERE id = $1`,
      [companyId],
    );

    const cats = (
      await database.query<{ id: string; name: string }>(
        "SELECT id, name FROM company_expense_category WHERE company_id = $1 AND NOT archived ORDER BY position",
        [companyId],
      )
    ).rows;
    const findCat = (match: RegExp) => {
      const found = cats.find((c) => match.test(c.name));
      if (!found) throw new Error(`Missing category matching ${match}`);
      return found;
    };
    ({ id: subsCatId, name: subsCatName } = findCat(/subscription/i));
    ({ id: travelCatId, name: travelCatName } = findCat(/travel/i));
    ({ id: officeCatId, name: officeCatName } = findCat(/office/i));
  });

  afterAll(async () => {
    await database.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it("enforces CRUD, priority reordering, membership checks, VAT/category validation, and cross-company isolation", async () => {
    const r1 = await rules.createBankRule(owner, companyId, {
      name: "Vercel hosting",
      matchValue: "vercel",
      categoryId: subsCatId,
      vatRateId: "uk-rc-20",
      expenseDescription: "Vercel Pro",
    });
    const r2 = await rules.createBankRule(owner, companyId, {
      name: "Trainline",
      matchValue: "trainline",
      matchOperator: "contains",
      currencyFilter: "GBP",
      minAmountMinor: "500",
      maxAmountMinor: "50000",
      categoryId: travelCatId,
      vatRateId: "uk-zero",
    });

    expect(r1.position).toBe(0);
    expect(r2.position).toBe(1);
    expect(r1.autoApprove).toBe(false);

    // Outsider cannot read or mutate rules.
    await expect(rules.listBankRules(outsider, companyId)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(rules.deleteBankRule(outsider, companyId, r1.id)).rejects.toMatchObject({
      code: "not-found",
    });

    // Cross-company rule delete fails with not-found.
    await expect(rules.deleteBankRule(owner, otherCompanyId, r1.id)).rejects.toMatchObject({
      code: "not-found",
    });

    // VAT rate on non-VAT-registered company is rejected.
    await expect(
      rules.createBankRule(owner, otherCompanyId, {
        name: "Invalid VAT",
        matchValue: "foo",
        categoryId: subsCatId,
        vatRateId: "uk-std-20",
      }),
    ).rejects.toBeInstanceOf(BankRuleError);

    // Reorder rules cleanly; reject stale/partial permutations.
    const reordered = await rules.reorderBankRules(owner, companyId, [r2.id, r1.id]);
    expect(reordered.map((r) => r.id)).toEqual([r2.id, r1.id]);
    expect(reordered.map((r) => r.position)).toEqual([0, 1]);

    await expect(rules.reorderBankRules(owner, companyId, [r2.id])).rejects.toMatchObject({
      code: "conflict",
    });

    // Update rule and verify persistence.
    const updated = await rules.updateBankRule(owner, companyId, r1.id, {
      name: "Vercel Cloud",
      matchValue: "vercel inc",
      categoryId: subsCatId,
      vatRateId: "uk-rc-20",
      expenseDescription: "Vercel hosting",
      enabled: true,
      autoApprove: false,
    });
    expect(updated.name).toBe("Vercel Cloud");
    expect(updated.matchValue).toBe("vercel inc");

    await rules.deleteBankRule(owner, companyId, r1.id);
    await rules.deleteBankRule(owner, companyId, r2.id);
    expect(await rules.listBankRules(owner, companyId)).toEqual([]);
  });

  it("applies multi-rule batches atomically with idempotency, rollback on stale/locked rows, and rule attribution", async () => {
    const rSubs = await rules.createBankRule(owner, companyId, {
      name: "Figma",
      matchValue: "figma",
      categoryId: subsCatId,
      vatRateId: "uk-std-20",
      expenseDescription: "Figma design tool",
    });
    const rTravel = await rules.createBankRule(owner, companyId, {
      name: "LNER Rail",
      matchValue: "lner",
      categoryId: travelCatId,
      vatRateId: "uk-zero",
    });

    const csv = revolutCsv([
      {
        date: "2026-04-12",
        id: "batch-tx-2",
        type: "CARD_PAYMENT",
        description: "LNER TRAIN TICKET",
        amount: "-65.00",
        balance: "915.00",
      },
      {
        date: "2026-04-10",
        id: "batch-tx-1",
        type: "CARD_PAYMENT",
        description: "FIGMA INC",
        amount: "-20.00",
        balance: "980.00",
      },
    ]);
    const preview = await statements.preview(owner, companyId, csv);
    await statements.confirm(owner, companyId, csv, preview.fileHash);

    const txs = await statements.listTransactions(owner, companyId);
    const txFigma = requireItem(
      txs.find((t) => t.transactionId === "batch-tx-1"),
      "batch-tx-1",
    );
    const txLner = requireItem(
      txs.find((t) => t.transactionId === "batch-tx-2"),
      "batch-tx-2",
    );

    // Stale evidenceHash on one item rolls back the entire batch.
    await expect(
      rules.applyBankRuleBatch(owner, companyId, {
        approvalId: randomUUID(),
        items: [
          {
            transactionId: txFigma.id,
            evidenceHash: txFigma.evidenceHash,
            ruleId: rSubs.id,
            category: subsCatId,
            categoryName: subsCatName,
            vatRateId: "uk-std-20",
            expenseDescription: "Figma design tool",
          },
          {
            transactionId: txLner.id,
            evidenceHash: "stale-hash",
            ruleId: rTravel.id,
            category: travelCatId,
            categoryName: travelCatName,
            vatRateId: "uk-zero",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Confirm rollback left both unapproved.
    const afterRollback = await statements.listTransactions(owner, companyId);
    expect(afterRollback.find((t) => t.id === txFigma.id)?.expenseCategory).toBeNull();
    expect(afterRollback.find((t) => t.id === txLner.id)?.expenseCategory).toBeNull();

    // Valid heterogeneous batch applies both with distinct categories/VAT and stays idempotent on retry.
    const approvalId = randomUUID();
    const payload = {
      approvalId,
      items: [
        {
          transactionId: txFigma.id,
          evidenceHash: txFigma.evidenceHash,
          ruleId: rSubs.id,
          category: subsCatId,
          categoryName: subsCatName,
          vatRateId: "uk-std-20",
          expenseDescription: "Figma design tool",
        },
        {
          transactionId: txLner.id,
          evidenceHash: txLner.evidenceHash,
          ruleId: rTravel.id,
          category: travelCatId,
          categoryName: travelCatName,
          vatRateId: "uk-zero",
        },
      ],
    };
    const first = await rules.applyBankRuleBatch(owner, companyId, payload);
    expect(first.recordedCount).toBe(2);
    const retry = await rules.applyBankRuleBatch(owner, companyId, payload);
    expect(retry.recordedCount).toBe(2);

    // Conflicting payload on same approvalId throws conflict.
    const firstItem = requireItem(payload.items[0], "first batch item");
    await expect(
      rules.applyBankRuleBatch(owner, companyId, {
        ...payload,
        items: [firstItem],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const afterApply = await statements.listTransactions(owner, companyId);
    const appliedFigma = requireItem(
      afterApply.find((t) => t.id === txFigma.id),
      "appliedFigma",
    );
    const appliedLner = requireItem(
      afterApply.find((t) => t.id === txLner.id),
      "appliedLner",
    );
    expect(appliedFigma.expenseCategory).toBe(subsCatId);
    expect(appliedFigma.expenseDescription).toBe("Figma design tool");
    expect(appliedFigma.bankRuleId).toBe(rSubs.id);
    expect(appliedFigma.bankRuleName).toBe("Figma");
    expect(appliedFigma.autoApproved).toBeUndefined();
    expect(appliedLner.expenseCategory).toBe(travelCatId);
    expect(appliedLner.bankRuleName).toBe("LNER Rail");

    // Deleting a rule keeps the historical bankRuleName snapshot while clearing bankRuleId.
    await rules.deleteBankRule(owner, companyId, rSubs.id);
    const afterDelete = await statements.listTransactions(owner, companyId);
    const figmaAfterDelete = requireItem(
      afterDelete.find((t) => t.id === txFigma.id),
      "figmaAfterDelete",
    );
    expect(figmaAfterDelete.bankRuleId).toBeUndefined();
    expect(figmaAfterDelete.bankRuleName).toBe("Figma");

    await rules.deleteBankRule(owner, companyId, rTravel.id);
  });

  it("auto-approves unlocked matching expenses on CSV import and bank sync while honouring priority, VAT date, and reversals", async () => {
    // Rule #1 (priority 0): suggest-only for "amazon books" -> must block lower-priority auto-approve!
    const rBooksSuggest = await rules.createBankRule(owner, companyId, {
      name: "Amazon Books (review)",
      matchValue: "amazon books",
      categoryId: officeCatId,
      autoApprove: false,
    });
    // Rule #2 (priority 1): auto-approve for "amazon" with 20% VAT.
    const rAmazonAuto = await rules.createBankRule(owner, companyId, {
      name: "Amazon auto",
      matchValue: "amazon",
      categoryId: subsCatId,
      vatRateId: "uk-std-20",
      expenseDescription: "Amazon AWS",
      autoApprove: true,
    });
    expect(rBooksSuggest.position).toBeLessThan(rAmazonAuto.position);

    // Import CSV with:
    // 1. 2025-12-15 AMAZON WEB SERVICES (pre-VAT-registration date -> must NOT auto-approve with VAT!)
    // 2. 2026-04-20 AMAZON BOOKS LONDON (hits higher-priority suggest-only rule -> must NOT auto-approve!)
    // 3. 2026-04-21 AMAZON WEB SERVICES (hits auto-approve rule on VAT-eligible date -> MUST auto-approve!)
    // 4. 2026-04-22 AMAZON REFUND (+£15.00 incoming credit -> ineligible, must NOT auto-approve!)
    const csv = revolutCsv([
      {
        date: "2026-04-22",
        id: "auto-tx-4",
        type: "CARD_REFUND",
        description: "AMAZON REFUND",
        amount: "15.00",
        balance: "840.00",
      },
      {
        date: "2026-04-21",
        id: "auto-tx-3",
        type: "CARD_PAYMENT",
        description: "AMAZON WEB SERVICES",
        amount: "-120.00",
        balance: "825.00",
      },
      {
        date: "2026-04-20",
        id: "auto-tx-2",
        type: "CARD_PAYMENT",
        description: "AMAZON BOOKS LONDON",
        amount: "-25.00",
        balance: "945.00",
      },
      {
        date: "2025-12-15",
        id: "auto-tx-1",
        type: "CARD_PAYMENT",
        description: "AMAZON WEB SERVICES",
        amount: "-30.00",
        balance: "970.00",
      },
    ]);
    const preview = await statements.preview(owner, companyId, csv);
    const result = await statements.confirm(owner, companyId, csv, preview.fileHash);
    expect(result.importedCount).toBe(4);
    expect(result.autoApprovedCount).toBe(1);

    const txs = await statements.listTransactions(owner, companyId);
    const txPreVat = requireItem(
      txs.find((t) => t.transactionId === "auto-tx-1"),
      "auto-tx-1",
    );
    const txBooks = requireItem(
      txs.find((t) => t.transactionId === "auto-tx-2"),
      "auto-tx-2",
    );
    const txAws = requireItem(
      txs.find((t) => t.transactionId === "auto-tx-3"),
      "auto-tx-3",
    );
    const txRefund = requireItem(
      txs.find((t) => t.transactionId === "auto-tx-4"),
      "auto-tx-4",
    );

    expect(txPreVat.expenseCategory).toBeNull();
    expect(txBooks.expenseCategory).toBeNull();
    expect(txRefund.expenseCategory).toBeNull();
    expect(txAws.expenseCategory).toBe(subsCatId);
    expect(txAws.expenseDescription).toBe("Amazon AWS");
    expect(txAws.bankRuleId).toBe(rAmazonAuto.id);
    expect(txAws.bankRuleName).toBe("Amazon auto");
    expect(txAws.autoApproved).toBe(true);

    // Reversing an auto-approved expense and manually re-approving clears autoApproved.
    await treatments.reverseExpense(owner, companyId, {
      transactionId: txAws.id,
      evidenceHash: txAws.evidenceHash,
      approvalGeneration: txAws.expenseApprovalGeneration ?? 1,
      reason: "Actually hardware purchase",
    });
    await expenses.recordExpense(owner, companyId, {
      approvalId: randomUUID(),
      transactionId: txAws.id,
      evidenceHash: txAws.evidenceHash,
      category: officeCatId,
      categoryName: officeCatName,
    });
    const afterManual = requireItem(
      (await statements.listTransactions(owner, companyId)).find((t) => t.id === txAws.id),
      "afterManual",
    );
    expect(afterManual.expenseCategory).toBe(officeCatId);
    expect(afterManual.autoApproved).toBeUndefined();
    expect(afterManual.bankRuleId).toBeUndefined();

    // Verify Open Banking / API bank sync (`ingestBankTransactions`) also auto-approves cleanly!
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM company WHERE id = $1 FOR UPDATE", [companyId]);
      const counts = await ingestBankTransactions(client, {
        companyId,
        actorUserId: owner,
        provider: "enable-banking",
        accountName: "Starling GBP",
        currency: "GBP",
        syncBatchKey: `sync-${randomUUID()}`,
        importedAt: new Date("2026-04-25T10:00:00Z"),
        transactions: [
          {
            externalId: "eb-aws-1",
            completedDate: "2026-04-24",
            bookedAt: "2026-04-24T09:00:00Z",
            description: "AMAZON CLOUD UK",
            reference: "AWS-441",
            amount: createMoney(-4800n, "GBP"),
          },
          {
            externalId: "eb-books-1",
            completedDate: "2026-04-24",
            bookedAt: "2026-04-24T09:05:00Z",
            description: "AMAZON BOOKS DIRECT",
            reference: "BK-11",
            amount: createMoney(-1500n, "GBP"),
          },
        ],
      });
      await client.query("COMMIT");
      expect(counts.importedCount).toBe(2);
      expect(counts.autoApprovedCount).toBe(1);
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    const syncedTxs = await statements.listTransactions(owner, companyId);
    const ebAws = requireItem(
      syncedTxs.find((t) => t.transactionId === "eb-aws-1"),
      "eb-aws-1",
    );
    const ebBooks = requireItem(
      syncedTxs.find((t) => t.transactionId === "eb-books-1"),
      "eb-books-1",
    );
    expect(ebAws.expenseCategory).toBe(subsCatId);
    expect(ebAws.autoApproved).toBe(true);
    expect(ebBooks.expenseCategory).toBeNull();
  });

  it("enforces cross-company isolation, period locks, archived categories, exchange exclusion, long descriptions, and strict batch validation", async () => {
    // Add a custom category belonging ONLY to otherCompanyId to verify strict tenant isolation.
    const otherOnlyCatId = `other-only-${randomUUID().slice(0, 8)}`;
    await database.query(
      `INSERT INTO company_expense_category (company_id, id, name, group_key, position, archived)
       VALUES ($1, $2, 'Other Tenant Custom', 'operating', 99, false)`,
      [otherCompanyId, otherOnlyCatId],
    );
    const otherRule = await rules.createBankRule(owner, otherCompanyId, {
      name: "Other rule",
      matchValue: "other",
      categoryId: otherOnlyCatId,
    });

    // Cross-company categoryId must be rejected on createBankRule.
    await expect(
      rules.createBankRule(owner, companyId, {
        name: "Cross-tenant cat",
        matchValue: "evil",
        categoryId: otherOnlyCatId,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Descriptions >200 chars up to 1000 chars succeed; >1000 chars throws BankRuleError("validation").
    const longDesc = "Detailed recurring infrastructure hosting subscription ".repeat(7).trim();
    expect(longDesc.length).toBeGreaterThan(200);
    const longRule = await rules.createBankRule(owner, companyId, {
      name: "Long desc rule",
      matchValue: "digitalocean",
      categoryId: subsCatId,
      expenseDescription: longDesc,
    });
    expect(longRule.expenseDescription).toBe(longDesc);

    // Revolut EXCHANGE legs matching a rule keyword must NEVER auto-approve.
    const rExchangeAuto = await rules.createBankRule(owner, companyId, {
      name: "Revolut exchange keyword",
      matchValue: "exchanged to",
      categoryId: officeCatId,
      autoApprove: true,
    });

    const csv = revolutCsv([
      {
        date: "2026-05-02",
        id: "edge-exch-1",
        type: "EXCHANGE",
        description: "Exchanged to EUR",
        amount: "-50.00",
        balance: "700.00",
      },
      {
        date: "2026-05-01",
        id: "edge-open-1",
        type: "CARD_PAYMENT",
        description: "DIGITALOCEAN CLOUD",
        amount: "-35.00",
        balance: "750.00",
      },
      {
        date: "2026-02-15",
        id: "edge-locked-1",
        type: "CARD_PAYMENT",
        description: "DIGITALOCEAN CLOUD",
        amount: "-35.00",
        balance: "785.00",
      },
    ]);
    const preview = await statements.preview(owner, companyId, csv);
    const importRes = await statements.confirm(owner, companyId, csv, preview.fileHash);
    expect(importRes.autoApprovedCount).toBeUndefined();

    const txs = await statements.listTransactions(owner, companyId);
    const txExch = requireItem(
      txs.find((t) => t.transactionId === "edge-exch-1"),
      "edge-exch-1",
    );
    const txOpen = requireItem(
      txs.find((t) => t.transactionId === "edge-open-1"),
      "edge-open-1",
    );
    const txLocked = requireItem(
      txs.find((t) => t.transactionId === "edge-locked-1"),
      "edge-locked-1",
    );
    const txPreVat = requireItem(
      txs.find((t) => t.transactionId === "auto-tx-1"),
      "auto-tx-1",
    );
    expect(txExch.expenseCategory).toBeNull();

    // Whitespace-padded duplicate transactionId rejected with validation.
    await expect(
      rules.applyBankRuleBatch(owner, companyId, {
        approvalId: randomUUID(),
        items: [
          {
            transactionId: txOpen.id,
            evidenceHash: txOpen.evidenceHash,
            ruleId: longRule.id,
            category: subsCatId,
            categoryName: subsCatName,
          },
          {
            transactionId: ` ${txOpen.id} `,
            evidenceHash: txOpen.evidenceHash,
            ruleId: longRule.id,
            category: subsCatId,
            categoryName: subsCatName,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // >1000-char expenseDescription is wrapped as BankRuleError("validation").
    await expect(
      rules.applyBankRuleBatch(owner, companyId, {
        approvalId: randomUUID(),
        items: [
          {
            transactionId: txOpen.id,
            evidenceHash: txOpen.evidenceHash,
            ruleId: longRule.id,
            category: subsCatId,
            categoryName: subsCatName,
            expenseDescription: "x".repeat(1001),
          },
        ],
      }),
    ).rejects.toBeInstanceOf(BankRuleError);

    // Cross-company ruleId rejected in applyBankRuleBatch.
    await expect(
      rules.applyBankRuleBatch(owner, companyId, {
        approvalId: randomUUID(),
        items: [
          {
            transactionId: txOpen.id,
            evidenceHash: txOpen.evidenceHash,
            ruleId: otherRule.id,
            category: subsCatId,
            categoryName: subsCatName,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // First item having stale categoryName when second item shares categoryId with current name must be rejected.
    await expect(
      rules.applyBankRuleBatch(owner, companyId, {
        approvalId: randomUUID(),
        items: [
          {
            transactionId: txLocked.id,
            evidenceHash: txLocked.evidenceHash,
            ruleId: longRule.id,
            category: subsCatId,
            categoryName: "Stale Name",
          },
          {
            transactionId: txOpen.id,
            evidenceHash: txOpen.evidenceHash,
            ruleId: longRule.id,
            category: subsCatId,
            categoryName: subsCatName,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Pre-VAT-registration transaction with vatRateId rejected in batch apply.
    await expect(
      rules.applyBankRuleBatch(owner, companyId, {
        approvalId: randomUUID(),
        items: [
          {
            transactionId: txPreVat.id,
            evidenceHash: txPreVat.evidenceHash,
            ruleId: longRule.id,
            category: subsCatId,
            categoryName: subsCatName,
            vatRateId: "uk-std-20",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Lock books through 2026-03-31: batch containing a locked date rolls back atomically.
    await database.query("UPDATE company SET books_locked_through = '2026-03-31' WHERE id = $1", [
      companyId,
    ]);
    await expect(
      rules.applyBankRuleBatch(owner, companyId, {
        approvalId: randomUUID(),
        items: [
          {
            transactionId: txOpen.id,
            evidenceHash: txOpen.evidenceHash,
            ruleId: longRule.id,
            category: subsCatId,
            categoryName: subsCatName,
            expenseDescription: longDesc,
          },
          {
            transactionId: txLocked.id,
            evidenceHash: txLocked.evidenceHash,
            ruleId: longRule.id,
            category: subsCatId,
            categoryName: subsCatName,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Verify txOpen stayed unapproved after locked-batch rollback, then approve txOpen alone with longDesc.
    const afterLockRollback = await statements.listTransactions(owner, companyId);
    expect(afterLockRollback.find((t) => t.id === txOpen.id)?.expenseCategory).toBeNull();
    const okLong = await rules.applyBankRuleBatch(owner, companyId, {
      approvalId: randomUUID(),
      items: [
        {
          transactionId: txOpen.id,
          evidenceHash: txOpen.evidenceHash,
          ruleId: longRule.id,
          category: subsCatId,
          categoryName: subsCatName,
          expenseDescription: longDesc,
        },
      ],
    });
    expect(okLong.recordedCount).toBe(1);

    // Archiving a category prevents auto-approval on that rule.
    const rArchivedAuto = await rules.createBankRule(owner, companyId, {
      name: "Archived travel auto",
      matchValue: "uber trip",
      categoryId: travelCatId,
      autoApprove: true,
    });
    await database.query(
      "UPDATE company_expense_category SET archived = true WHERE company_id = $1 AND id = $2",
      [companyId, travelCatId],
    );
    const archivedCsv = revolutCsv([
      {
        date: "2026-05-05",
        id: "edge-uber-1",
        type: "CARD_PAYMENT",
        description: "UBER TRIP LONDON",
        amount: "-14.00",
        balance: "686.00",
      },
    ]);
    const archPreview = await statements.preview(owner, companyId, archivedCsv);
    const archImport = await statements.confirm(
      owner,
      companyId,
      archivedCsv,
      archPreview.fileHash,
    );
    expect(archImport.autoApprovedCount).toBeUndefined();

    // Clean up temporary flags/rules.
    await database.query("UPDATE company SET books_locked_through = NULL WHERE id = $1", [
      companyId,
    ]);
    await database.query(
      "UPDATE company_expense_category SET archived = false WHERE company_id = $1 AND id = $2",
      [companyId, travelCatId],
    );
    await rules.deleteBankRule(owner, companyId, rArchivedAuto.id);
    await rules.deleteBankRule(owner, companyId, rExchangeAuto.id);
    await rules.deleteBankRule(owner, companyId, longRule.id);
  });
});
