import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { money } from "../director-loans/repaymentTestFixture";
import { balanceSheetStore } from "./store";
import { balanceSheetTestFixture } from "./testFixture";

vi.mock("server-only", () => ({}));
const databaseUrl = process.env.AMBIAL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("Company balance sheet", () => {
  const {
    database,
    user,
    other,
    outsider,
    company,
    loans,
    expenses,
    movements,
    personalExpense,
    invoice,
    payments,
    personal,
    store,
    load,
    expenseInput,
  } = balanceSheetTestFixture();
  const balances = async (companyId: string, date?: string) => {
    const result = await load(companyId, date);
    expect(result.issues).toEqual([]);
    return Object.fromEntries(result.lines.map((line) => [line.account, line.amount.minorUnits]));
  };

  it("loads all recorded history through the inclusive cutoff, with source evidence and no writes", async () => {
    const companyId = await company();
    const [later] = await movements(companyId, [
      { date: "2026-11-03", amount: "-20.00", balance: "80.00", type: "CARD_PAYMENT" },
    ]);
    const [earlier] = await movements(companyId, [
      { date: "2026-09-01", amount: "100.00", balance: "100.00" },
    ]);
    if (!earlier || !later) throw new Error("Synthetic movements unavailable.");
    await loans.recordDirectorLoan(user, companyId, {
      transactionId: earlier.id,
      evidenceHash: earlier.evidenceHash,
      approvalId: randomUUID(),
    });
    await expenses.recordExpense(
      user,
      companyId,
      await expenseInput(companyId, {
        transactionId: later.id,
        evidenceHash: later.evidenceHash,
        expectedBefore: money("0"),
      }),
    );
    const before = await database.query(
      "SELECT * FROM statement_transaction WHERE company_id = $1",
      [companyId],
    );
    expect(await balances(companyId, "2026-11-02")).toEqual({
      cash: "10000",
      "director-payable": "10000",
    });
    expect(await balances(companyId, "2026-11-03")).toEqual({
      cash: "8000",
      "director-payable": "10000",
      earnings: "-2000",
    });
    expect(
      (await load(companyId)).lines
        .flatMap((line) => line.entries)
        .some((entry) => entry.source.id === later.id && entry.source.date === "2026-11-03"),
    ).toBe(true);
    expect(
      (
        await database.query("SELECT * FROM statement_transaction WHERE company_id = $1", [
          companyId,
        ])
      ).rows,
    ).toEqual(before.rows);
  });

  it("adds GBP cash from closing GBP/EUR wallet evidence without changing full-sheet completeness", async () => {
    const companyId = await company();
    await movements(companyId, [{ date: "2026-11-01", amount: "10.00", balance: "100.00" }]);
    await movements(companyId, [
      { date: "2026-11-02", amount: "20.00", balance: "200.00", currency: "EUR" },
    ]);
    await movements(companyId, [{ date: "2026-12-01", amount: "999.00", balance: "1099.00" }]);
    const rate = {
      date: "2026-11-27",
      from: "EUR" as const,
      to: "GBP" as const,
      rate: "0.85",
      source: "https://example.test/ecb",
    };
    const readRates = vi.fn(async () => [rate]);
    const report = await balanceSheetStore(database, readRates).loadBalanceSheet(
      user,
      companyId,
      "2026-11-29",
    );
    expect(report.lines).toEqual([]);
    expect(report.issues).toEqual(
      expect.arrayContaining(["opening-balance", "unreviewed", "multiple-currencies"]),
    );
    expect(report.cashValuation).toMatchObject({
      total: { currency: "GBP", minorUnits: "27000" },
      asOf: "2026-11-29",
      missingCount: 0,
    });
    expect(report.cashValuation?.wallets.map((wallet) => wallet.observedDate)).toEqual([
      "2026-11-01",
      "2026-11-02",
    ]);
    expect(report.cashValuation?.wallets[1]?.rate).toMatchObject({
      date: "2026-11-27",
      currency: "EUR",
      baseCurrency: "GBP",
      baseUnitsPerUnit: "0.85",
      sourceUrl: "https://example.test/ecb",
      method: "direct",
    });
    expect(readRates).toHaveBeenCalledWith(database, "2026-11-22", "2026-11-29");
  });

  it("recognizes issued receivables before a later bank payment rather than counting the payment as income", async () => {
    const companyId = await company();
    const issued = await invoice(companyId);
    const [receipt] = await movements(companyId, [
      { date: "2026-11-03", amount: "100.00", balance: "100.00" },
    ]);
    if (!receipt) throw new Error("Synthetic receipt unavailable.");
    await payments.matchPayment(user, companyId, {
      approvalId: randomUUID(),
      invoiceId: issued.id,
      invoiceVersion: issued.version,
      transactionId: receipt.id,
      evidenceHash: receipt.evidenceHash,
    });
    expect(await balances(companyId, "2026-10-01")).toEqual({
      receivables: "10000",
      earnings: "10000",
    });
    expect(await balances(companyId, "2026-11-03")).toEqual({
      cash: "10000",
      receivables: "0",
      earnings: "10000",
    });
    expect(await load(companyId, "2026-09-30")).toMatchObject({
      currencies: [],
      issues: [],
      lines: [],
    });
  });

  it("corrects reversed personal expenses in their original period and keeps different payers' balances separate", async () => {
    const companyId = await company();
    const first = await personalExpense(companyId);
    await personalExpense(companyId);
    const [repayment] = await movements(companyId, [
      { date: "2026-11-03", amount: "-48.00", balance: "-48.00", type: "TRANSFER" },
    ]);
    if (!repayment) throw new Error("Synthetic repayment unavailable.");
    const repayPreview = await loans.previewDirectorLoanRepayment(user, companyId, {
      transactionId: repayment.id,
      evidenceHash: repayment.evidenceHash,
    });
    await loans.recordDirectorLoanRepayment(user, companyId, {
      transactionId: repayment.id,
      evidenceHash: repayment.evidenceHash,
      expectedBefore: money("4800"),
      partyId: repayPreview.partyId,
      previewToken: repayPreview.previewToken,
    });
    await personal.reversePersonalExpense(user, companyId, {
      expenseId: first.id,
      reason: "Duplicate entry",
      amount: first.amount,
    });
    await personalExpense(companyId, other);
    expect(await balances(companyId)).toEqual({
      "director-receivable": "2400",
      "director-payable": "2400",
      earnings: "-4800",
      overdraft: "4800",
    });
    expect(await balances(companyId, "2026-10-31")).toEqual({
      "director-payable": "4800",
      earnings: "-4800",
    });
    expect(
      (await load(companyId)).lines
        .flatMap((line) => line.entries)
        .some((entry) => entry.source.id === first.id),
    ).toBe(false);
  });

  it("allows personal expenses without bank records and isolates company membership and data", async () => {
    const companyId = await company();
    await personalExpense(companyId);
    await invoice(await company(), "2026-10-01", "999.00", "EUR");
    expect(await balances(companyId)).toEqual({ "director-payable": "2400", earnings: "-2400" });
    await expect(store.loadBalanceSheet(outsider, companyId, "2026-11-30")).rejects.toMatchObject({
      code: "not-found",
    });
    await database.query("DELETE FROM company_member WHERE company_id = $1 AND user_id = $2", [
      companyId,
      user,
    ]);
    await expect(load(companyId)).rejects.toMatchObject({ code: "not-found" });
    await expect(store.loadBalanceSheet(other, companyId, "2026-02-30")).rejects.toMatchObject({
      code: "validation",
    });
  });

  it("keeps cash and overdrafts separate for two wallets in one currency", async () => {
    const companyId = await company();
    const [advance] = await movements(companyId, [
      { date: "2026-11-01", amount: "100.00", balance: "100.00", account: "positive" },
    ]);
    const [expense] = await movements(companyId, [
      {
        date: "2026-11-01",
        amount: "-20.00",
        balance: "-20.00",
        account: "overdrawn",
        type: "FEE",
      },
    ]);
    if (!advance || !expense) throw new Error("Synthetic movements unavailable.");
    await loans.recordDirectorLoan(user, companyId, {
      transactionId: advance.id,
      evidenceHash: advance.evidenceHash,
      approvalId: randomUUID(),
    });
    await expenses.recordExpense(
      user,
      companyId,
      await expenseInput(companyId, {
        transactionId: expense.id,
        evidenceHash: expense.evidenceHash,
        expectedBefore: money("0"),
      }),
    );
    expect(await balances(companyId)).toEqual({
      cash: "10000",
      "director-payable": "10000",
      earnings: "-2000",
      overdraft: "2000",
    });
  });

  it("reconciles approved foreign-currency card purchases settled in GBP on the Balance Sheet", async () => {
    const companyId = await company();
    const [cardSpend] = await movements(companyId, [
      {
        date: "2026-11-03",
        amount: "-10.50",
        balance: "-10.50",
        type: "CARD_PAYMENT",
        originalCurrency: "USD",
      },
    ]);
    if (!cardSpend) throw new Error("Synthetic foreign card spend unavailable.");
    await expenses.recordExpense(
      user,
      companyId,
      await expenseInput(companyId, {
        transactionId: cardSpend.id,
        evidenceHash: cardSpend.evidenceHash,
        expectedBefore: money("0"),
      }),
    );
    expect(await balances(companyId)).toEqual({
      overdraft: "1050",
      earnings: "-1050",
    });
  });

  it("withholds lines for nonzero openings, gaps, unreviewed activity, unsupported FX and several currencies", async () => {
    const companyId = await company();
    const [advance] = await movements(companyId, [
      { date: "2026-11-01", amount: "100.00", balance: "120.00" },
    ]);
    if (!advance) throw new Error("Synthetic advance unavailable.");
    await loans.recordDirectorLoan(user, companyId, {
      transactionId: advance.id,
      evidenceHash: advance.evidenceHash,
      approvalId: randomUUID(),
    });
    await movements(companyId, [
      { date: "2026-11-02", amount: "-20.00", balance: "90.00", type: "CARD_PAYMENT" },
    ]);
    await movements(companyId, [
      {
        date: "2026-11-03",
        amount: "-20.00",
        balance: "70.00",
        type: "CARD_PAYMENT",
        originalCurrency: "EUR",
      },
    ]);
    await personalExpense(companyId, user, "2026-11-01", "100", "USD");
    const result = await load(companyId);
    expect(result.lines).toEqual([]);
    expect(result.currencies).toEqual(["GBP", "USD"]);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        "opening-balance",
        "statement-gap",
        "unreviewed",
        "unsupported",
        "multiple-currencies",
      ]),
    );
    expect(await load(companyId, "2026-10-31")).toMatchObject({
      currencies: [],
      issues: [],
      lines: [],
    });
  });

  it("conservatively rejects independent same-day files and matched payments dated before their invoice", async () => {
    const companyId = await company();
    const issued = await invoice(companyId, "2026-11-10");
    const [receipt] = await movements(companyId, [
      { date: "2026-11-01", amount: "100.00", balance: "100.00" },
    ]);
    if (!receipt) throw new Error("Synthetic receipt unavailable.");
    await database.query(
      "INSERT INTO invoice_payment_match(company_id,transaction_id,invoice_id,evidence_hash,invoice_version,approved_by) VALUES($1,$2,$3,$4,$5,$6)",
      [companyId, receipt.id, issued.id, receipt.evidenceHash, issued.version, user],
    );
    expect(await load(companyId, "2026-11-01")).toMatchObject({
      issues: ["unsupported"],
      lines: [],
    });
    await movements(companyId, [{ date: "2026-11-01", amount: "10.00", balance: "110.00" }]);
    expect((await load(companyId)).issues).toEqual(
      expect.arrayContaining(["statement-gap", "opening-balance"]),
    );
  });

  it("supports same-file reverse order within one date and preserves exact large amounts", async () => {
    const companyId = await company();
    const rows = await movements(companyId, [
      { date: "2026-11-01", amount: "0.01", balance: "9007199254740993.02" },
      { date: "2026-11-01", amount: "9007199254740993.01", balance: "9007199254740993.01" },
    ]);
    for (const row of rows)
      await loans.recordDirectorLoan(user, companyId, {
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        approvalId: randomUUID(),
      });
    expect(await balances(companyId)).toEqual({
      cash: "900719925474099302",
      "director-payable": "900719925474099302",
    });
  });
});
