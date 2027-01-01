import { describe, expect, it, vi } from "vitest";
import { money, repaymentTestFixture } from "./repaymentTestFixture";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Persistent director loan repayments", () => {
  const {
    database,
    loans,
    statements,
    user,
    other,
    outsider,
    company,
    payment,
    advance,
    setup,
    saved,
  } = repaymentTestFixture();

  it("previews exact balances, preserves source evidence, retries the precise approval and nets reports", async () => {
    const { companyId, input } = await setup();
    const evidence = (
      await database.query("SELECT * FROM statement_transaction WHERE company_id=$1", [companyId])
    ).rows;
    const wallets = await statements.listWallets(user, companyId);
    expect(await loans.previewDirectorLoanRepayment(user, companyId, input)).toMatchObject({
      before: money("10000"),
      repayment: money("3000"),
      after: money("7000"),
      eligible: true,
      partyId: input.partyId,
    });
    await loans.recordDirectorLoanRepayment(user, companyId, input);
    const original = await saved(companyId);
    expect(await statements.listWallets(user, companyId)).toEqual(wallets);
    await advance(companyId, "10.00", "2026-11-02");
    await loans.recordDirectorLoanRepayment(user, companyId, input);
    expect(await saved(companyId)).toEqual(original);
    expect(original).toMatchObject([
      {
        ...{ company_id: companyId, transaction_id: input.transactionId },
        lender_user_id: user,
        approved_by: user,
        minor_units: "3000",
        expected_before_minor_units: "10000",
      },
    ]);
    expect(
      (
        await database.query(
          "SELECT * FROM statement_transaction WHERE id=ANY($1::text[]) ORDER BY id",
          [evidence.map((row) => row.id)],
        )
      ).rows,
    ).toEqual(evidence.toSorted((a, b) => a.id.localeCompare(b.id)));
    expect(wallets).toHaveLength(1);
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-09")).toEqual([
      money("11000"),
    ]);
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-30")).toEqual([
      money("8000"),
    ]);
    expect(await loans.listDirectorLoanTotals(user, companyId, "2026-11-09")).toEqual([
      { lent: money("11000"), repaid: money("0"), owed: money("11000") },
    ]);
    expect(await loans.listDirectorLoanTotals(user, companyId, "2026-11-30")).toEqual([
      { lent: money("11000"), repaid: money("3000"), owed: money("8000") },
    ]);
    await expect(
      loans.recordDirectorLoanRepayment(user, companyId, {
        ...input,
        expectedBefore: money("11000"),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(loans.recordDirectorLoanRepayment(other, companyId, input)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(loans.previewDirectorLoanRepayment(user, companyId, input)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("returns an overpayment preview, rejects confirmation and allows exact full repayment", async () => {
    const { companyId, input } = await setup();
    const tooMuch = await payment(companyId, "-100.01");
    const tooMuchPreview = await loans.previewDirectorLoanRepayment(user, companyId, tooMuch);
    expect(tooMuchPreview).toMatchObject({
      before: money("10000"),
      repayment: money("10001"),
      after: money("-1"),
      eligible: false,
      partyId: input.partyId,
    });
    await expect(
      loans.recordDirectorLoanRepayment(user, companyId, {
        ...tooMuch,
        expectedBefore: money("10000"),
        partyId: input.partyId,
        previewToken: tooMuchPreview.previewToken,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    const full = await payment(companyId, "-100.00");
    const fullPreview = await loans.previewDirectorLoanRepayment(user, companyId, full);
    await loans.recordDirectorLoanRepayment(user, companyId, {
      ...full,
      expectedBefore: fullPreview.before,
      partyId: fullPreview.partyId,
      previewToken: fullPreview.previewToken,
    });
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-30")).toEqual([
      money("0"),
    ]);
  });

  it("only uses this lender's advances in this company and currency through the payment date", async () => {
    const companyId = await company();
    await advance(companyId, "900.00", "2026-11-01", other);
    await advance(companyId, "900.00", "2026-11-01", user, "EUR");
    await advance(await company(), "900.00");
    await advance(companyId, "900.00", "2026-11-20");
    const transaction = await payment(companyId);
    expect(await loans.previewDirectorLoanRepayment(user, companyId, transaction)).toMatchObject({
      before: money("0"),
      eligible: false,
    });
    await advance(companyId, "30.00");
    const txPreview = await loans.previewDirectorLoanRepayment(user, companyId, transaction);
    await loans.recordDirectorLoanRepayment(user, companyId, {
      ...transaction,
      expectedBefore: txPreview.before,
      partyId: txPreview.partyId,
      previewToken: txPreview.previewToken,
    });
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-10")).toEqual([
      { currency: "EUR", minorUnits: "90000" },
      money("90000"),
    ]);
  });

  it("protects future historical balances when a repayment is backdated", async () => {
    const companyId = await company();
    await advance(companyId);
    const earlier = await payment(companyId, "-30.00", "2026-11-10");
    const earlierPreview = await loans.previewDirectorLoanRepayment(user, companyId, earlier);
    expect(earlierPreview).toMatchObject({
      before: money("10000"),
      eligible: true,
    });
    const later = await payment(companyId, "-80.00", "2026-11-20");
    const laterPreview = await loans.previewDirectorLoanRepayment(user, companyId, later);
    await loans.recordDirectorLoanRepayment(user, companyId, {
      ...later,
      expectedBefore: laterPreview.before,
      partyId: laterPreview.partyId,
      previewToken: laterPreview.previewToken,
    });
    await advance(companyId, "100.00", "2026-11-25");
    expect(await loans.previewDirectorLoanRepayment(user, companyId, earlier)).toMatchObject({
      before: money("10000"),
      after: money("7000"),
      eligible: false,
    });
    await expect(
      loans.recordDirectorLoanRepayment(user, companyId, {
        ...earlier,
        expectedBefore: earlierPreview.before,
        partyId: earlierPreview.partyId,
        previewToken: earlierPreview.previewToken,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await saved(companyId)).toHaveLength(1);
  });

  it("rejects stale reviews and serializes competing repayments and identical retries", async () => {
    const { companyId, input } = await setup();
    const second = await payment(companyId, "-80.00");
    const secondPreview = await loans.previewDirectorLoanRepayment(user, companyId, second);
    const results = await Promise.allSettled([
      loans.recordDirectorLoanRepayment(user, companyId, input),
      loans.recordDirectorLoanRepayment(user, companyId, {
        ...second,
        expectedBefore: secondPreview.before,
        partyId: secondPreview.partyId,
        previewToken: secondPreview.previewToken,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect(await saved(companyId)).toHaveLength(1);
    const another = await setup();
    await Promise.all([
      loans.recordDirectorLoanRepayment(user, another.companyId, another.input),
      loans.recordDirectorLoanRepayment(user, another.companyId, another.input),
    ]);
    expect(await saved(another.companyId)).toHaveLength(1);
    const stale = await setup();
    await advance(stale.companyId, "1.00");
    await expect(
      loans.recordDirectorLoanRepayment(user, stale.companyId, stale.input),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await saved(stale.companyId)).toEqual([]);
  });

  it("rechecks membership, business profile, evidence and company ownership", async () => {
    const { companyId, input } = await setup();
    for (const operation of [loans.previewDirectorLoanRepayment, loans.recordDirectorLoanRepayment])
      await expect(operation(outsider, companyId, input)).rejects.toMatchObject({
        code: "not-found",
      });
    await expect(
      loans.recordDirectorLoanRepayment(user, await company(), input),
    ).rejects.toMatchObject({ code: "not-found" });
    await expect(
      loans.recordDirectorLoanRepayment(user, companyId, { ...input, evidenceHash: "stale" }),
    ).rejects.toMatchObject({ code: "conflict" });
    const unsupported = await company(false);
    const transaction = await payment(unsupported);
    await expect(
      loans.previewDirectorLoanRepayment(user, unsupported, transaction),
    ).rejects.toMatchObject({ code: "validation" });
    await database.query("UPDATE company SET country_code=NULL,business_type=NULL WHERE id=$1", [
      companyId,
    ]);
    await expect(loans.recordDirectorLoanRepayment(user, companyId, input)).rejects.toMatchObject({
      code: "validation",
    });
    expect(await saved(companyId)).toEqual([]);
  });

  it("rejects invalid payment types and forged reviewed money", async () => {
    const { companyId, input } = await setup();
    const incoming = await payment(companyId, "1.00", "2026-11-10", "GBP", "TOPUP");
    const fee = await payment(companyId, "-1.00", "2026-11-10", "GBP", "FEE");
    for (const transaction of [incoming, fee])
      await expect(
        loans.previewDirectorLoanRepayment(user, companyId, transaction),
      ).rejects.toMatchObject({ code: "validation" });
    await expect(
      loans.recordDirectorLoanRepayment(user, companyId, { ...input, expectedBefore: money("01") }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      loans.recordDirectorLoanRepayment(user, companyId, {
        ...input,
        expectedBefore: { currency: "EUR", minorUnits: "10000" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("keeps high-value amounts exact without rounding", async () => {
    const companyId = await company();
    await advance(companyId, "9007199254740993.01");
    const transaction = await payment(companyId, "-9007199254740993.00");
    const expectedBefore = money("900719925474099301");
    const txPreview = await loans.previewDirectorLoanRepayment(user, companyId, transaction);
    expect(txPreview).toMatchObject({
      before: expectedBefore,
      after: money("1"),
      eligible: true,
    });
    await loans.recordDirectorLoanRepayment(user, companyId, {
      ...transaction,
      expectedBefore,
      partyId: txPreview.partyId,
      previewToken: txPreview.previewToken,
    });
    expect(await loans.listDirectorLoanBalances(user, companyId, "2026-11-30")).toEqual([
      money("1"),
    ]);
  });

  it("constrains repayments to the transaction's company and exact positive minor units", async () => {
    const { companyId, input } = await setup();
    const foreignCompany = await company();
    const partyFor = async (targetCompany: string) =>
      (
        await database.query<{ id: string }>(
          "SELECT id FROM company_party WHERE company_id = $1 LIMIT 1",
          [targetCompany],
        )
      ).rows[0]?.id;
    const companyPartyId = await partyFor(companyId);
    const foreignPartyId = await partyFor(foreignCompany);
    const insert = (
      targetCompany: string,
      partyId: string | undefined,
      units: string,
      before = "10000",
    ) =>
      database.query(
        "INSERT INTO director_loan_repayment(company_id,transaction_id,evidence_hash,currency,minor_units,expected_before_minor_units,lender_user_id,party_id,approved_by) VALUES($1,$2,$3,'GBP',$4,$5,$6,$7,$6)",
        [targetCompany, input.transactionId, input.evidenceHash, units, before, user, partyId],
      );
    await expect(insert(foreignCompany, foreignPartyId, "3000")).rejects.toMatchObject({
      code: "23503",
    });
    for (const units of ["0", "-1", "1.5"])
      await expect(insert(companyId, companyPartyId, units)).rejects.toMatchObject({
        code: "23514",
      });
    await expect(insert(companyId, companyPartyId, "3000", "2999")).rejects.toMatchObject({
      code: "23514",
    });
    await loans.recordDirectorLoanRepayment(user, companyId, input);
    await expect(insert(companyId, companyPartyId, "3000")).rejects.toMatchObject({
      code: "23505",
    });
  });
});
