import { beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  getUser: vi.fn(),
  recordExpense: vi.fn(),
  recordExpenses: vi.fn(),
  changeExpenseCategories: vi.fn(),
  listPaymentCandidates: vi.fn(),
  matchPayment: vi.fn(),
  recordDirectorLoan: vi.fn(),
  recordDirectorLoans: vi.fn(),
  previewDirectorLoanRepayment: vi.fn(),
  recordDirectorLoanRepayment: vi.fn(),
  recordBankTreatment: vi.fn(),
  reverseBankTreatment: vi.fn(),
  reverseBankExpense: vi.fn(),
  listStripePayoutCandidates: vi.fn(),
  matchStripePayout: vi.fn(),
  reverseStripePayoutMatch: vi.fn(),
  createBankRule: vi.fn(),
  updateBankRule: vi.fn(),
  deleteBankRule: vi.fn(),
  reorderBankRules: vi.fn(),
  applyBankRuleBatch: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("@/server/session", () => ({ getUser: boundary.getUser }));
vi.mock("@/server/expenses", () => ({
  changeExpenseCategories: boundary.changeExpenseCategories,
  recordExpense: boundary.recordExpense,
  recordExpenses: boundary.recordExpenses,
  ExpenseStoreError: class ExpenseStoreError extends Error {},
}));
vi.mock("@/server/payments", () => ({
  listPaymentCandidates: boundary.listPaymentCandidates,
  matchPayment: boundary.matchPayment,
  PaymentMatchError: class PaymentMatchError extends Error {
    constructor(
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("@/server/director-loans", () => ({
  recordDirectorLoan: boundary.recordDirectorLoan,
  recordDirectorLoans: boundary.recordDirectorLoans,
  previewDirectorLoanRepayment: boundary.previewDirectorLoanRepayment,
  recordDirectorLoanRepayment: boundary.recordDirectorLoanRepayment,
  DirectorLoanError: class DirectorLoanError extends Error {
    constructor(
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("@/server/treatments", () => ({
  recordBankTreatment: boundary.recordBankTreatment,
  reverseBankTreatment: boundary.reverseBankTreatment,
  reverseBankExpense: boundary.reverseBankExpense,
  BankTreatmentError: class BankTreatmentError extends Error {
    constructor(
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("@/server/stripe-payouts", () => ({
  listStripePayoutCandidates: boundary.listStripePayoutCandidates,
  matchStripePayout: boundary.matchStripePayout,
  reverseStripePayoutMatch: boundary.reverseStripePayoutMatch,
  StripePayoutError: class StripePayoutError extends Error {
    constructor(
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("@/server/bank-rules", () => ({
  createBankRule: boundary.createBankRule,
  updateBankRule: boundary.updateBankRule,
  deleteBankRule: boundary.deleteBankRule,
  reorderBankRules: boundary.reorderBankRules,
  applyBankRuleBatch: boundary.applyBankRuleBatch,
  BankRuleError: class BankRuleError extends Error {
    constructor(
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: boundary.revalidatePath }));

import { BankRuleError } from "@/server/bank-rules";
import { DirectorLoanError } from "@/server/director-loans";
import { PaymentMatchError } from "@/server/payments";
import { StripePayoutError } from "@/server/stripe-payouts";
import { BankTreatmentError } from "@/server/treatments";
import {
  applyBankRuleBatchAction,
  approveExpenseAction,
  approveExpensesAction,
  changeExpenseCategoriesAction,
  createBankRuleAction,
  deleteBankRuleAction,
  listPaymentCandidatesAction,
  listStripePayoutCandidatesAction,
  matchPaymentAction,
  matchStripePayoutAction,
  previewDirectorLoanRepaymentAction,
  recordBankTreatmentAction,
  recordDirectorLoanAction,
  recordDirectorLoanRepaymentAction,
  recordDirectorLoansAction,
  reorderBankRulesAction,
  reverseBankExpenseAction,
  reverseBankTreatmentAction,
  reverseStripePayoutMatchAction,
  updateBankRuleAction,
} from "./actions";

const reportPaths = [
  "/app/companies/company-one/transactions",
  "/app/companies/company-one/reports",
  "/app/companies/company-one/reports/profit-and-loss",
  "/app/companies/company-one/reports/balance-sheet",
  "/app/companies/company-one/reports/director-loans",
  "/app/companies/company-one/reports/bank-statements",
  "/app/companies/company-one",
];
const revalidated = () => boundary.revalidatePath.mock.calls.map(([path]) => path);

const input = {
  approvalId: "expense-approval-one",
  transactionId: "payment-one",
  evidenceHash: "evidence-one",
  category: "category-software",
  categoryName: "Software",
  expenseDescription: "Shared design subscription",
};

beforeEach(() => {
  vi.resetAllMocks();
  boundary.getUser.mockResolvedValue({ id: "signed-in-user" });
  boundary.recordExpense.mockResolvedValue({ transactionId: input.transactionId });
});

it("requires a signed-in person before recording an expense", async () => {
  boundary.getUser.mockResolvedValue(null);
  expect(await approveExpenseAction("company-one", input)).toHaveProperty("error");
  expect(boundary.recordExpense).not.toHaveBeenCalled();
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
});

it("records the selected evidence and category for the signed-in person and refreshes the company figures", async () => {
  expect(await approveExpenseAction("company-one", input)).toEqual({ success: true });
  expect(boundary.recordExpense).toHaveBeenCalledWith("signed-in-user", "company-one", input);
  expect(revalidated()).toEqual(expect.arrayContaining(reportPaths));
});

it("keeps unexpected storage errors private and allows retry", async () => {
  boundary.recordExpense.mockRejectedValueOnce(new Error("private database details"));
  const failed = await approveExpenseAction("company-one", input);
  expect(failed).toEqual({ error: "The expense could not be approved. Please try again." });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
  expect(await approveExpenseAction("company-one", input)).toEqual({ success: true });
});

it("ties a bulk approval to the signed-in user and only refreshes reports after it succeeds", async () => {
  const batch = {
    approvalId: "38a0ecde-169a-4387-9119-acb7ab72c17c",
    transactions: [{ transactionId: input.transactionId, evidenceHash: input.evidenceHash }],
    category: input.category,
    categoryName: input.categoryName,
  };
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await approveExpensesAction("company-one", batch)).toHaveProperty("error");
  expect(boundary.recordExpenses).not.toHaveBeenCalled();
  boundary.recordExpenses.mockRejectedValueOnce(new Error("private database details"));
  expect(await approveExpensesAction("company-one", batch)).toEqual({
    error: "The result could not be confirmed. Retry this approval to check the selected expenses.",
  });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
  expect(await approveExpensesAction("company-one", batch)).toEqual({ success: true });
  expect(boundary.recordExpenses).toHaveBeenLastCalledWith("signed-in-user", "company-one", batch);
  expect(revalidated()).toEqual(expect.arrayContaining(reportPaths));
});

const matchInput = {
  approvalId: "match-approval-one",
  transactionId: "incoming-one",
  evidenceHash: "incoming-evidence",
  invoiceId: "invoice-one",
  invoiceVersion: 3,
};

it("loads payment candidates only for the signed-in person and selected company transaction", async () => {
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await listPaymentCandidatesAction("company-one", "incoming-one")).toHaveProperty("error");
  expect(boundary.listPaymentCandidates).not.toHaveBeenCalled();
  boundary.listPaymentCandidates.mockResolvedValueOnce([]);
  expect(await listPaymentCandidatesAction("company-one", "incoming-one")).toEqual({ data: [] });
  expect(boundary.listPaymentCandidates).toHaveBeenCalledWith(
    "signed-in-user",
    "company-one",
    "incoming-one",
  );
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
});

it("authenticates payment confirmation and refreshes all affected company figures after matching", async () => {
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await matchPaymentAction("company-one", matchInput)).toHaveProperty("error");
  expect(boundary.matchPayment).not.toHaveBeenCalled();
  expect(await matchPaymentAction("company-one", matchInput)).toEqual({ success: true });
  expect(boundary.matchPayment).toHaveBeenCalledWith("signed-in-user", "company-one", matchInput);
  expect(revalidated()).toEqual(
    expect.arrayContaining([...reportPaths, "/app/companies/company-one/invoices"]),
  );
});

it("requires renewed review for stale matches and keeps unexpected matching errors private", async () => {
  boundary.matchPayment.mockRejectedValueOnce(
    new PaymentMatchError("conflict", "Invoice changed. Review it again."),
  );
  expect(await matchPaymentAction("company-one", matchInput)).toEqual({
    error: "Invoice changed. Review it again.",
    stale: true,
  });
  boundary.matchPayment.mockRejectedValueOnce(new Error("private database details"));
  expect(await matchPaymentAction("company-one", matchInput)).toEqual({
    error: "The match result could not be confirmed. Retry this match to check its result.",
  });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
});

const loanInput = {
  transactionId: "incoming-one",
  evidenceHash: "incoming-evidence",
  approvalId: "loan-approval-one",
};

it("records loans only for the signed-in person and refreshes the affected company figures", async () => {
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await recordDirectorLoanAction("company-one", loanInput)).toHaveProperty("error");
  expect(boundary.recordDirectorLoan).not.toHaveBeenCalled();
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
  expect(await recordDirectorLoanAction("company-one", loanInput)).toEqual({ success: true });
  expect(boundary.recordDirectorLoan).toHaveBeenCalledExactlyOnceWith(
    "signed-in-user",
    "company-one",
    loanInput,
  );
  expect(revalidated()).toEqual(expect.arrayContaining(reportPaths));
});

it("requires renewed loan review for conflicts and keeps unexpected storage errors private", async () => {
  boundary.recordDirectorLoan.mockRejectedValueOnce(
    new DirectorLoanError("conflict", "The payment changed. Review it again."),
  );
  expect(await recordDirectorLoanAction("company-one", loanInput)).toEqual({
    error: "The payment changed. Review it again.",
    stale: true,
  });
  boundary.recordDirectorLoan.mockRejectedValueOnce(new Error("private database details"));
  expect(await recordDirectorLoanAction("company-one", loanInput)).toEqual({
    error: "The loan result could not be confirmed. Retry this confirmation to check its result.",
  });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
});

it("authenticates the batch loan confirmation and refreshes figures only after the whole selection succeeds", async () => {
  const items = [
    loanInput,
    {
      transactionId: "incoming-two",
      evidenceHash: "second-evidence",
      approvalId: "loan-approval-two",
    },
  ];
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await recordDirectorLoansAction("company-one", items)).toHaveProperty("error");
  expect(boundary.recordDirectorLoans).not.toHaveBeenCalled();
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
  boundary.recordDirectorLoans.mockRejectedValueOnce(
    new DirectorLoanError("conflict", "The payment changed. Review it again."),
  );
  expect(await recordDirectorLoansAction("company-one", items)).toEqual({
    error: "The payment changed. Review it again.",
    stale: true,
  });
  boundary.recordDirectorLoans.mockRejectedValueOnce(new Error("private database details"));
  expect(await recordDirectorLoansAction("company-one", items)).toEqual({
    error: "The loan result could not be confirmed. Retry this confirmation to check its result.",
  });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
  expect(await recordDirectorLoansAction("company-one", items)).toEqual({ success: true });
  expect(boundary.recordDirectorLoans).toHaveBeenLastCalledWith(
    "signed-in-user",
    "company-one",
    items,
  );
  expect(revalidated()).toEqual(expect.arrayContaining(reportPaths));
});

const repaymentInput = {
  transactionId: "outgoing-one",
  evidenceHash: "outgoing-evidence",
  expectedBefore: { currency: "GBP", minorUnits: "12000" } as const,
  partyId: "party-one",
  previewToken: "a".repeat(64),
};

it("authenticates repayment previews and loads the exact company evidence without writing", async () => {
  const evidence = {
    transactionId: repaymentInput.transactionId,
    evidenceHash: repaymentInput.evidenceHash,
  };
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await previewDirectorLoanRepaymentAction("company-one", evidence)).toHaveProperty("error");
  expect(boundary.previewDirectorLoanRepayment).not.toHaveBeenCalled();
  const preview = {
    before: repaymentInput.expectedBefore,
    repayment: { currency: "GBP", minorUnits: "4000" },
    after: { currency: "GBP", minorUnits: "8000" },
    eligible: true,
    partyId: "party-one",
    partyName: "Founder",
    previewToken: repaymentInput.previewToken,
  };
  boundary.previewDirectorLoanRepayment.mockResolvedValueOnce(preview);
  expect(await previewDirectorLoanRepaymentAction("company-one", evidence)).toEqual({
    data: preview,
  });
  expect(boundary.previewDirectorLoanRepayment).toHaveBeenCalledExactlyOnceWith(
    "signed-in-user",
    "company-one",
    evidence,
  );
  expect(boundary.recordDirectorLoanRepayment).not.toHaveBeenCalled();
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
});

it("records repayment against the reviewed balance for the signed-in person and refreshes figures only on success", async () => {
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await recordDirectorLoanRepaymentAction("company-one", repaymentInput)).toHaveProperty(
    "error",
  );
  expect(boundary.recordDirectorLoanRepayment).not.toHaveBeenCalled();
  expect(await recordDirectorLoanRepaymentAction("company-one", repaymentInput)).toEqual({
    success: true,
  });
  expect(boundary.recordDirectorLoanRepayment).toHaveBeenCalledExactlyOnceWith(
    "signed-in-user",
    "company-one",
    repaymentInput,
  );
  expect(revalidated()).toEqual(expect.arrayContaining(reportPaths));
});

it("requires renewed review after a repayment conflict and keeps unexpected repayment errors private", async () => {
  boundary.recordDirectorLoanRepayment.mockRejectedValueOnce(
    new DirectorLoanError("conflict", "The balance changed. Review it again."),
  );
  expect(await recordDirectorLoanRepaymentAction("company-one", repaymentInput)).toEqual({
    error: "The balance changed. Review it again.",
    stale: true,
  });
  boundary.recordDirectorLoanRepayment.mockRejectedValueOnce(new Error("private database details"));
  expect(await recordDirectorLoanRepaymentAction("company-one", repaymentInput)).toEqual({
    error:
      "The repayment result could not be confirmed. Retry this confirmation to check its result.",
  });
  boundary.previewDirectorLoanRepayment.mockRejectedValueOnce(
    new DirectorLoanError("conflict", "The payment changed. Review it again."),
  );
  expect(await previewDirectorLoanRepaymentAction("company-one", repaymentInput)).toEqual({
    error: "The payment changed. Review it again.",
    stale: true,
  });
  boundary.previewDirectorLoanRepayment.mockRejectedValueOnce(
    new Error("private database details"),
  );
  expect(await previewDirectorLoanRepaymentAction("company-one", repaymentInput)).toEqual({
    error: "The repayment could not be loaded. Please try again.",
  });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
});

it("ties category changes to the signed-in person and refreshes the report after confirmation", async () => {
  const change = {
    approvalId: "correction-one",
    category: "marketing",
    categoryName: "Marketing",
    transactions: [
      {
        transactionId: input.transactionId,
        evidenceHash: input.evidenceHash,
        category: input.category,
        categoryName: input.categoryName,
        categoryRevision: 0,
        approvalGeneration: 1,
      },
    ],
  };
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await changeExpenseCategoriesAction("company-one", change)).toHaveProperty("error");
  expect(boundary.changeExpenseCategories).not.toHaveBeenCalled();
  boundary.changeExpenseCategories.mockRejectedValueOnce(new Error("internal error"));
  expect(await changeExpenseCategoriesAction("company-one", change)).toEqual({
    error: "The category change could not be confirmed. Try again.",
  });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();
  expect(await changeExpenseCategoriesAction("company-one", change)).toEqual({ success: true });
  expect(boundary.changeExpenseCategories).toHaveBeenLastCalledWith(
    "signed-in-user",
    "company-one",
    change,
  );
  expect(boundary.revalidatePath).toHaveBeenCalledWith(
    "/app/companies/company-one/reports/profit-and-loss",
  );
});

it("authenticates Stripe payout matching and refreshes company figures on success", async () => {
  const matchInput = {
    approvalId: "stripe-match-1",
    transactionId: "incoming-one",
    evidenceHash: "incoming-evidence",
    batchId: "batch-one",
  };
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await listStripePayoutCandidatesAction("company-one", "incoming-one")).toHaveProperty(
    "error",
  );
  expect(boundary.listStripePayoutCandidates).not.toHaveBeenCalled();

  boundary.listStripePayoutCandidates.mockResolvedValueOnce([]);
  expect(await listStripePayoutCandidatesAction("company-one", "incoming-one")).toEqual({
    data: [],
  });

  expect(await matchStripePayoutAction("company-one", matchInput)).toEqual({ success: true });
  expect(boundary.matchStripePayout).toHaveBeenCalledWith(
    "signed-in-user",
    "company-one",
    matchInput,
  );
  expect(revalidated()).toEqual(
    expect.arrayContaining([...reportPaths, "/app/companies/company-one/bank-accounts/stripe"]),
  );

  boundary.getUser.mockResolvedValueOnce(null);
  expect(await matchStripePayoutAction("company-one", matchInput)).toHaveProperty("error");

  boundary.matchStripePayout.mockRejectedValueOnce(
    new StripePayoutError("conflict", "Payout already matched."),
  );
  expect(await matchStripePayoutAction("company-one", matchInput)).toEqual({
    error: "Payout already matched.",
    stale: true,
  });

  boundary.revalidatePath.mockReset();
  const reverseInput = {
    transactionId: "incoming-one",
    matchId: "match-one",
    evidenceHash: "incoming-evidence",
    reason: "Wrong payout selected",
  };
  expect(await reverseStripePayoutMatchAction("company-one", reverseInput)).toEqual({
    success: true,
  });
  expect(boundary.reverseStripePayoutMatch).toHaveBeenCalledWith(
    "signed-in-user",
    "company-one",
    reverseInput,
  );
  expect(revalidated()).toEqual(
    expect.arrayContaining([...reportPaths, "/app/companies/company-one/bank-accounts/stripe"]),
  );
});

it("authenticates bank treatments and classification reversals and maps conflicts to stale", async () => {
  const treatmentInput = {
    approvalId: "treat-1",
    transactionId: "tx-1",
    evidenceHash: "hash-1",
    kind: "tax-payment" as const,
  };
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await recordBankTreatmentAction("company-one", treatmentInput)).toHaveProperty("error");
  expect(boundary.recordBankTreatment).not.toHaveBeenCalled();

  boundary.recordBankTreatment.mockRejectedValueOnce(
    new BankTreatmentError("conflict", "Transaction changed."),
  );
  expect(await recordBankTreatmentAction("company-one", treatmentInput)).toEqual({
    error: "Transaction changed.",
    stale: true,
  });

  expect(await recordBankTreatmentAction("company-one", treatmentInput)).toEqual({ success: true });
  expect(revalidated()).toEqual(expect.arrayContaining(reportPaths));

  boundary.revalidatePath.mockReset();
  expect(
    await reverseBankTreatmentAction("company-one", {
      transactionId: "tx-1",
      treatmentId: "treat-row-1",
      evidenceHash: "hash-1",
      reason: "Entered in error",
    }),
  ).toEqual({ success: true });
  expect(revalidated()).toEqual(expect.arrayContaining(reportPaths));

  boundary.revalidatePath.mockReset();
  expect(
    await reverseBankExpenseAction("company-one", {
      transactionId: "tx-2",
      evidenceHash: "hash-2",
      approvalGeneration: 1,
      reason: "Personal spend",
    }),
  ).toEqual({ success: true });
  expect(revalidated()).toEqual(expect.arrayContaining(reportPaths));
});

it("authenticates bank rule CRUD and batch application and keeps unexpected errors private", async () => {
  const ruleInput = {
    name: "Vercel",
    matchValue: "vercel",
    categoryId: "category-software",
  };
  boundary.getUser.mockResolvedValueOnce(null);
  expect(await createBankRuleAction("company-one", ruleInput)).toHaveProperty("error");
  expect(boundary.createBankRule).not.toHaveBeenCalled();

  const savedRule = { id: "rule-1", ...ruleInput };
  boundary.createBankRule.mockResolvedValueOnce(savedRule);
  expect(await createBankRuleAction("company-one", ruleInput)).toEqual({ data: savedRule });
  expect(boundary.revalidatePath).toHaveBeenCalledWith("/app/companies/company-one/transactions");

  boundary.revalidatePath.mockReset();
  boundary.updateBankRule.mockRejectedValueOnce(new Error("db failure"));
  expect(await updateBankRuleAction("company-one", "rule-1", ruleInput)).toEqual({
    error: "The bank rule could not be saved. Please try again.",
  });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();

  boundary.deleteBankRule.mockResolvedValueOnce(undefined);
  expect(await deleteBankRuleAction("company-one", "rule-1")).toEqual({ success: true });
  expect(boundary.revalidatePath).toHaveBeenCalledWith("/app/companies/company-one/transactions");

  boundary.reorderBankRules.mockResolvedValueOnce([savedRule]);
  expect(await reorderBankRulesAction("company-one", ["rule-2", "rule-1"])).toEqual({
    data: [savedRule],
  });

  const batchInput = {
    approvalId: "batch-1",
    items: [
      {
        transactionId: "tx-1",
        evidenceHash: "hash-1",
        ruleId: "rule-1",
        category: "category-software",
        categoryName: "Software",
      },
    ],
  };
  boundary.revalidatePath.mockReset();
  boundary.applyBankRuleBatch.mockRejectedValueOnce(
    new BankRuleError("conflict", "Transaction changed."),
  );
  expect(await applyBankRuleBatchAction("company-one", batchInput)).toEqual({
    error: "Transaction changed.",
    stale: true,
  });
  expect(boundary.revalidatePath).not.toHaveBeenCalled();

  boundary.applyBankRuleBatch.mockResolvedValueOnce({ recordedCount: 1 });
  expect(await applyBankRuleBatchAction("company-one", batchInput)).toEqual({
    recordedCount: 1,
  });
  expect(revalidated()).toEqual(
    expect.arrayContaining([...reportPaths, "/app/companies/company-one/reports/vat-return"]),
  );
});
