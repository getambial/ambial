import { randomUUID } from "node:crypto";
import type { InvoiceTerms } from "@ambial/core/invoices";
import { describe, expect, it, vi } from "vitest";
import { invoiceStore } from "../invoice-store";
import { paymentStore } from "../payments/store";
import { money, repaymentTestFixture } from "./repaymentTestFixture";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Persistent batch director loan advances", () => {
  const { database, loans, statements, user, other, outsider, company, payment } =
    repaymentTestFixture();
  const deposit = async (companyId: string, amount = "100.00", currency = "GBP") => ({
    ...(await payment(companyId, amount, "2026-11-10", currency, "TOPUP")),
    approvalId: randomUUID(),
  });
  const saved = async (companyId: string) =>
    (
      await database.query(
        "SELECT * FROM director_loan_advance WHERE company_id=$1 ORDER BY transaction_id",
        [companyId],
      )
    ).rows;

  it("records the exact selection in its currencies without altering wallet evidence and retries once", async () => {
    const companyId = await company();
    const items = [
      await deposit(companyId, "9007199254740993.01"),
      await deposit(companyId, "0.01"),
      await deposit(companyId, "25.00", "EUR"),
    ];
    const evidence = await statements.listTransactions(user, companyId);
    const wallets = await statements.listWallets(user, companyId);
    await loans.recordDirectorLoans(user, companyId, items);
    const original = await saved(companyId);
    await Promise.all([
      loans.recordDirectorLoans(user, companyId, items),
      loans.recordDirectorLoans(user, companyId, items.toReversed()),
    ]);
    expect(await saved(companyId)).toEqual(original);
    expect(original).toHaveLength(3);
    for (const item of items)
      expect(original).toContainEqual(
        expect.objectContaining({
          transaction_id: item.transactionId,
          evidence_hash: item.evidenceHash,
          company_id: companyId,
          lender_user_id: user,
          approved_by: user,
        }),
      );
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-30")).toEqual([
      { currency: "EUR", minorUnits: "2500" },
      money("900719925474099302"),
    ]);
    expect(await statements.listWallets(user, companyId)).toEqual(wallets);
    expect(
      (await statements.listTransactions(user, companyId)).map(
        ({ directorLoanId: _id, ...row }) => ({
          ...row,
          directorLoan: false,
          paymentEligible: true,
          eligibleTreatments: ["other-income", "expense-refund", "owner-capital"],
        }),
      ),
    ).toEqual(evidence);
  });

  it("rejects malformed, empty and duplicate selections without recording anything", async () => {
    const companyId = await company();
    const item = await deposit(companyId);
    for (const items of [
      [],
      [item, item],
      [{ ...item, transactionId: "" }],
      [{ ...item, evidenceHash: " " }],
    ])
      await expect(loans.recordDirectorLoans(user, companyId, items)).rejects.toMatchObject({
        code: "validation",
      });
    expect(await saved(companyId)).toEqual([]);
  });

  it("rejects stale evidence or an ineligible receipt without recording the other deposits", async () => {
    const companyId = await company();
    const first = await deposit(companyId);
    const second = await deposit(companyId);
    await expect(
      loans.recordDirectorLoans(user, companyId, [first, { ...second, evidenceHash: "stale" }]),
    ).rejects.toMatchObject({ code: "conflict" });
    const withdrawal = { ...(await payment(companyId)), approvalId: randomUUID() };
    await expect(
      loans.recordDirectorLoans(user, companyId, [first, withdrawal]),
    ).rejects.toMatchObject({ code: "validation" });
    const exchange = {
      ...(await payment(companyId, "100.00", "2026-11-10", "GBP", "EXCHANGE")),
      approvalId: randomUUID(),
    };
    await expect(
      loans.recordDirectorLoans(user, companyId, [first, exchange]),
    ).rejects.toMatchObject({ code: "validation" });
    expect(await saved(companyId)).toEqual([]);
  });

  it("revalidates membership, company ownership and the business profile for the selection", async () => {
    const companyId = await company();
    const item = await deposit(companyId);
    await expect(loans.recordDirectorLoans(outsider, companyId, [item])).rejects.toMatchObject({
      code: "not-found",
    });
    const foreign = await deposit(await company());
    await expect(loans.recordDirectorLoans(user, companyId, [item, foreign])).rejects.toMatchObject(
      {
        code: "not-found",
      },
    );
    await database.query("UPDATE company SET country_code=NULL,business_type=NULL WHERE id=$1", [
      companyId,
    ]);
    await expect(loans.recordDirectorLoans(user, companyId, [item])).rejects.toMatchObject({
      code: "validation",
    });
    expect(await saved(companyId)).toEqual([]);
  });

  it("preserves identical single approvals and rejects another lender's receipt atomically", async () => {
    const companyId = await company();
    const first = await deposit(companyId);
    const second = await deposit(companyId);
    await loans.recordDirectorLoan(user, companyId, first);
    const original = await saved(companyId);
    await loans.recordDirectorLoans(user, companyId, [first, second]);
    expect(await saved(companyId)).toEqual(expect.arrayContaining(original));
    const third = await deposit(companyId);
    await expect(
      loans.recordDirectorLoans(other, companyId, [second, third]),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await saved(companyId)).toHaveLength(2);
    await database.query("UPDATE company SET country_code=NULL,business_type=NULL WHERE id=$1", [
      companyId,
    ]);
    await loans.recordDirectorLoans(user, companyId, [first, second]);
    expect(await saved(companyId)).toHaveLength(2);
  });

  it("serializes overlapping batches in opposite order and leaves the losing lender's other deposit pending", async () => {
    const companyId = await company();
    const shared = [await deposit(companyId), await deposit(companyId)];
    const firstOnly = await deposit(companyId);
    const secondOnly = await deposit(companyId);
    const results = await Promise.allSettled([
      loans.recordDirectorLoans(user, companyId, [...shared, firstOnly]),
      loans.recordDirectorLoans(other, companyId, [...shared.toReversed(), secondOnly]),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    const recorded = await saved(companyId);
    expect(recorded).toHaveLength(3);
    expect(new Set(recorded.map((row) => row.lender_user_id)).size).toBe(1);
    const losingOnly = results[0]?.status === "fulfilled" ? secondOnly : firstOnly;
    expect(recorded.map((row) => row.transaction_id)).not.toContain(losingOnly.transactionId);
  });

  it("locks multiple currency accounts consistently for disjoint simultaneous selections", async () => {
    const companyId = await company();
    const first = [await deposit(companyId), await deposit(companyId, "10.00", "EUR")];
    const second = [await deposit(companyId, "15.00", "EUR"), await deposit(companyId)];
    await Promise.all([
      loans.recordDirectorLoans(user, companyId, first),
      loans.recordDirectorLoans(user, companyId, second),
    ]);
    expect(await saved(companyId)).toHaveLength(4);
  });

  it("rolls back earlier inserts if a later deposit cannot be saved and permits retry", async () => {
    const companyId = await company();
    const items = [await deposit(companyId), await deposit(companyId)];
    await database.query(`CREATE FUNCTION reject_second_batch_advance() RETURNS trigger AS $$
      BEGIN
        IF (SELECT count(*) FROM director_loan_advance WHERE company_id=NEW.company_id) > 0 THEN
          RAISE EXCEPTION 'Synthetic batch insert failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`);
    await database.query(`CREATE TRIGGER reject_second_batch_advance
      BEFORE INSERT ON director_loan_advance FOR EACH ROW EXECUTE FUNCTION reject_second_batch_advance()`);
    try {
      await expect(loans.recordDirectorLoans(user, companyId, items)).rejects.toThrow(
        "Synthetic batch insert failure",
      );
      expect(await saved(companyId)).toEqual([]);
    } finally {
      await database.query("DROP TRIGGER reject_second_batch_advance ON director_loan_advance");
      await database.query("DROP FUNCTION reject_second_batch_advance()");
    }
    await loans.recordDirectorLoans(user, companyId, items);
    expect(await saved(companyId)).toHaveLength(2);
  });

  it("records a selection larger than a page without a batch cap", async () => {
    const companyId = await company();
    const items = [];
    for (let index = 0; index < 51; index++) items.push(await deposit(companyId, "0.01"));
    await loans.recordDirectorLoans(user, companyId, items);
    expect(await saved(companyId)).toHaveLength(51);
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-30")).toEqual([
      money("51"),
    ]);
  });

  it("allows only one treatment when invoice matching races a batch and preserves atomicity", async () => {
    const companyId = await company();
    const first = await deposit(companyId);
    const second = await deposit(companyId);
    const party = {
      name: "Synthetic company",
      addressLine1: "1 Example Road",
      addressLine2: "",
      city: "London",
      postalCode: "E1 1AA",
      country: "UK",
      email: "company@example.test",
    };
    const terms: InvoiceTerms = {
      customer: party.name,
      buyer: { ...party, id: "customer" },
      seller: party,
      description: "Synthetic services",
      amount: "100.00",
      currency: "GBP",
      issueDate: "2026-11-01",
      dueDate: "2026-11-30",
    };
    const invoices = invoiceStore(database);
    const draft = await invoices.createDraft(user, companyId, terms);
    const issued = await invoices.issue(user, companyId, draft.id, draft.version, draft.invoice);
    const results = await Promise.allSettled([
      loans.recordDirectorLoans(user, companyId, [first, second]),
      paymentStore(database).matchPayment(user, companyId, {
        ...first,
        invoiceId: issued.id,
        invoiceVersion: issued.version,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect(await saved(companyId)).toHaveLength(results[0]?.status === "fulfilled" ? 2 : 0);
  });
});
