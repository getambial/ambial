// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpeningBalancesData } from "@/lib/opening-balances";
import type { CompanyParty } from "@/lib/parties";
import { BankAccountsScreen } from "../bank-accounts/bank-accounts-screen";
import { ConnectedFeeds } from "../bank-accounts/connected-feeds";
import { DocumentsScreen } from "../documents/documents-screen";
import { InvoiceDetail } from "../invoices/invoice-detail";
import { InvoicesScreen } from "../invoices/invoices-screen";
import { PersonalExpenseDetail } from "../personal-expenses/personal-expense-detail";
import { PersonalExpenseDialog } from "../personal-expenses/personal-expense-dialog";
import { PersonalReceiptDialog } from "../personal-expenses/personal-receipt-dialog";
import { ShellProvider } from "../shell/shell-context";
import { BankRulesPanel } from "../transactions/bank-rules-panel";
import { BulkDepositReview } from "../transactions/bulk-deposit-review";
import { CategoryChangeDialog } from "../transactions/category-change-review";
import { DirectorLoanRepaymentDialog } from "../transactions/director-loan-repayment-dialog";
import { ImportedTransactionDetail } from "../transactions/imported-transaction-detail";
import { TransactionTable } from "../transactions/transaction-table";
import { TransactionsScreen } from "../transactions/transactions-screen";
import { CompanyOverview } from "./company-overview";
import { CompanySettings } from "./company-settings";
import { LockDateSettings } from "./lock-date-settings";
import { OpeningBalancesSettings } from "./opening-balances-settings";

vi.mock("@/app/app/companies/[companyId]/bank-accounts/wallet-actions", () => ({
  renameWalletAction: vi.fn(),
  linkWalletSourceAction: vi.fn(),
}));

vi.mock("@/app/app/companies/[companyId]/bank-accounts/sync-actions", () => ({
  connectTokenFeedAction: vi.fn(),
  disconnectBankConnectionAction: vi.fn(),
  listOAuthInstitutionsAction: vi.fn(),
  reconnectTokenFeedAction: vi.fn(),
  startOAuthFeedAction: vi.fn(),
  startOAuthReconnectAction: vi.fn(),
  syncBankConnectionAction: vi.fn(),
  toggleBankAccountSyncAction: vi.fn(),
}));
const personalActions = vi.hoisted(() => ({
  record: vi.fn(),
  attach: vi.fn(),
  reverse: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  recordPersonalExpenseAction: personalActions.record,
  attachPersonalReceiptAction: personalActions.attach,
  reversePersonalExpenseAction: personalActions.reverse,
}));
const txActions = vi.hoisted(() => ({
  previewRepayment: vi.fn(),
  recordRepayment: vi.fn(),
  reverseRepayment: vi.fn(),
  recordLoans: vi.fn(),
  changeCategories: vi.fn(),
}));
vi.mock("@/app/app/companies/[companyId]/transactions/actions", () => ({
  recordExpenseAction: vi.fn(),
  recordExpensesAction: vi.fn(),
  changeExpenseCategoriesAction: txActions.changeCategories,
  recordDirectorLoanAction: vi.fn(),
  recordDirectorLoansAction: txActions.recordLoans,
  previewDirectorLoanRepaymentAction: txActions.previewRepayment,
  recordDirectorLoanRepaymentAction: txActions.recordRepayment,
  reverseDirectorLoanRepaymentAction: txActions.reverseRepayment,
  createBankRuleAction: vi.fn(),
  updateBankRuleAction: vi.fn(),
  deleteBankRuleAction: vi.fn(),
  reorderBankRulesAction: vi.fn(),
  applyBankRuleBatchAction: vi.fn(),
}));

const boundary = vi.hoisted(() => ({
  save: vi.fn(),
  remove: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/app/app/companies/[companyId]/settings/opening-balance-actions", () => ({
  saveOpeningBalanceAction: boundary.save,
  deleteOpeningBalanceAction: boundary.remove,
}));
vi.mock("@/app/app/companies/[companyId]/settings/period-lock-actions", () => ({
  loadPeriodLockReadinessAction: vi.fn(),
  updatePeriodLockAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: boundary.refresh, replace: vi.fn() }),
  usePathname: () => "/app/companies/studio/documents",
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const company = {
  id: "studio",
  name: "Example Studio",
  businessProfile: { countryCode: "GB", businessType: "uk-ltd" },
} as const;

const wallet = {
  provider: "revolut",
  account: "Main GBP",
  currency: "GBP" as const,
  earliestDate: "2026-04-05",
  impliedOpening: { currency: "GBP" as const, minorUnits: "10000" },
};

function makeData(revision: number, minorUnits: string, id = "ob-wallet-1"): OpeningBalancesData {
  return {
    wallets: [wallet],
    balances: [
      {
        id,
        accountKind: "wallet",
        provider: "revolut" as const,
        account: "Main GBP",
        currency: "GBP",
        amount: { currency: "GBP", minorUnits },
        asOfDate: "2026-04-04",
        revision,
      },
    ],
  };
}

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  boundary.save.mockResolvedValue({
    data: {
      id: "ob-wallet-1",
      accountKind: "wallet",
      provider: "revolut" as const,
      account: "Main GBP",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "25000" },
      asOfDate: "2026-04-04",
      revision: 3,
    },
  });
  boundary.remove.mockResolvedValue({ success: true });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("blocks submitting a dirty wallet draft against a newer server revision until the latest balance is loaded", async () => {
  const renderWith = (data: OpeningBalancesData) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <OpeningBalancesSettings data={data} supportsDirectorLoan={true} />
    </ShellProvider>
  );

  const view = render(renderWith(makeData(1, "10000")));
  const amountInput = screen.getByLabelText("Opening balance (GBP)") as HTMLInputElement;
  expect(amountInput.value).toBe("100.00");

  // User starts editing revision 1 to £123
  fireEvent.change(amountInput, { target: { value: "123" } });

  // Server refreshes with revision 2 (£200.00) while draft is dirty
  view.rerender(renderWith(makeData(2, "20000")));

  // Form MUST warn and disable saving instead of submitting £123 with expectedRevision: 2!
  expect(screen.getByText(/opening balance changed elsewhere/i)).toBeTruthy();
  const saveButton = screen.getByRole("button", { name: "Save balance" }) as HTMLButtonElement;
  expect(saveButton.disabled).toBe(true);
  fireEvent.click(saveButton);
  expect(boundary.save).not.toHaveBeenCalled();

  // Loading latest balance adopts £200.00 at revision 2; subsequent edit submits expectedId + expectedRevision: 2 + operationId
  fireEvent.click(screen.getByRole("button", { name: "Load latest balance" }));
  expect(amountInput.value).toBe("200.00");
  fireEvent.change(amountInput, { target: { value: "250.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));

  await waitFor(() => expect(boundary.save).toHaveBeenCalledOnce());
  expect(boundary.save).toHaveBeenCalledWith(
    company.id,
    expect.objectContaining({
      accountKind: "wallet",
      amount: "250.00",
      expectedId: "ob-wallet-1",
      expectedRevision: 2,
      operationId: expect.any(String),
    }),
  );
});

it("renders opening balances read-only for bookkeepers who lack settings.manage permission", () => {
  render(
    <ShellProvider
      value={{
        company: { ...company, role: "bookkeeper" },
        companies: [company],
        email: "bookkeeper@example.test",
        currentUserId: "user-bookkeeper",
        parties: [
          {
            id: "party-alice",
            companyId: company.id,
            kind: "director",
            displayName: "Alice Director",
            linkedUserId: "user-owner",
            archived: false,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }}
    >
      <OpeningBalancesSettings data={makeData(1, "10000")} supportsDirectorLoan={true} />
    </ShellProvider>,
  );

  expect(screen.queryByRole("button", { name: "Save balance" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  expect((screen.getByLabelText("Opening balance (GBP)") as HTMLInputElement).disabled).toBe(true);
});

it("resets dirty director-loan drafts on target switch, tracks date-only edits, and retries rejected saves with the same operationId", async () => {
  const aliceParty = {
    id: "party-alice",
    companyId: company.id,
    kind: "director" as const,
    displayName: "Alice Director",
    linkedUserId: "user-owner",
    archived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const makeDirectorData = (
    revision: number,
    minorUnits: string,
    asOfDate = "2026-04-04",
  ): OpeningBalancesData => ({
    wallets: [],
    balances: [
      {
        id: "ob-dl-1",
        accountKind: "director-loan",
        payerUserId: "user-owner",
        partyId: aliceParty.id,
        partyName: aliceParty.displayName,
        currency: "GBP",
        amount: { currency: "GBP", minorUnits },
        asOfDate,
        revision,
      },
    ],
  });
  const renderDl = (data: OpeningBalancesData) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [aliceParty],
      }}
    >
      <OpeningBalancesSettings data={data} supportsDirectorLoan={true} />
    </ShellProvider>
  );

  // 1) Stale amount edit + currency switch GBP -> EUR -> GBP MUST reset to server's £200.00 (never submit stale £123 at rev 2!)
  const view = render(renderDl(makeDirectorData(1, "10000")));
  const amountInput = screen.getByLabelText("Opening balance") as HTMLInputElement;
  const currencySelect = screen.getByLabelText("Currency") as HTMLSelectElement;
  expect(amountInput.value).toBe("100.00");

  fireEvent.change(amountInput, { target: { value: "123" } });
  view.rerender(renderDl(makeDirectorData(2, "20000")));
  expect(screen.getByText(/opening balance changed elsewhere/i)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Save balance" }) as HTMLButtonElement).disabled).toBe(
    true,
  );

  fireEvent.change(currencySelect, { target: { value: "EUR" } });
  expect(amountInput.value).toBe("");
  fireEvent.change(currencySelect, { target: { value: "GBP" } });
  expect(amountInput.value).toBe("200.00");

  // 2) Date-only edit also triggers stale detection when server revision advances!
  const dateInput = screen.getByLabelText("Opening date") as HTMLInputElement;
  fireEvent.change(dateInput, { target: { value: "2026-04-01" } });
  view.rerender(renderDl(makeDirectorData(3, "20000", "2026-04-03")));
  expect(screen.getByText(/opening balance changed elsewhere/i)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Save balance" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole("button", { name: "Load latest balance" }));
  expect(dateInput.value).toBe("2026-04-03");

  // 3) Transport failure resets pending via try/finally and retries with the EXACT same operationId (L1)!
  boundary.save.mockRejectedValueOnce(new Error("Connection interrupted")).mockResolvedValueOnce({
    data: {
      id: "ob-dl-1",
      accountKind: "director-loan",
      payerUserId: "user-owner",
      partyId: aliceParty.id,
      partyName: aliceParty.displayName,
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "22500" },
      asOfDate: "2026-04-03",
      revision: 4,
    },
  });
  fireEvent.change(amountInput, { target: { value: "225.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  expect(await screen.findByText(/could not be confirmed/i)).toBeTruthy();

  const retryBtn = screen.getByRole("button", { name: "Save balance" }) as HTMLButtonElement;
  expect(retryBtn.disabled).toBe(false);
  fireEvent.click(retryBtn);
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(2));
  expect(boundary.save.mock.calls[0]).toEqual(boundary.save.mock.calls[1]);
});

it("gates ConnectedFeeds management controls on settings.manage and sync on bookkeeping.write", () => {
  const connection = {
    id: "conn-1",
    connectorId: "starling" as const,
    authKind: "token" as const,
    displayName: "Starling Business",
    status: "active" as const,
    lastSyncedAt: "2026-04-10T10:00:00.000Z",
    nextSyncAt: "2026-04-10T10:15:00.000Z",
    syncIntervalMinutes: 15,
    consentExpiresAt: null,
    lastError: null,
    consecutiveFailures: 0,
    createdAt: "2026-04-01T10:00:00.000Z",
    accounts: [
      {
        id: "acc-1",
        externalAccountId: "ext-1",
        accountName: "Main GBP",
        currency: "GBP" as const,
        syncEnabled: true,
        cursorDate: null,
        latestBalance: { currency: "GBP" as const, minorUnits: "10000" },
        latestBalanceAt: "2026-04-10T10:00:00.000Z",
      },
    ],
    recentRuns: [],
  };
  const connectors = [
    {
      id: "starling" as const,
      name: "Starling Bank",
      authKind: "token" as const,
      dataKind: "bank-transactions" as const,
      available: true,
      setupHint: "",
      docsUrl: "",
    },
  ];

  // Bookkeeper can Sync now, but CANNOT Connect / Reconnect / Disconnect / Pause!
  const bk = render(
    <ShellProvider
      value={{
        company: { ...company, role: "bookkeeper" },
        companies: [company],
        email: "bookkeeper@example.test",
        currentUserId: "user-bk",
        parties: [],
      }}
    >
      <ConnectedFeeds
        companyId={company.id}
        connections={[connection]}
        connectors={connectors}
        nowIso="2026-04-10T10:05:00.000Z"
      />
    </ShellProvider>,
  );
  expect(screen.getByText("Starling Business")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Connect bank feed" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Pause/i })).toBeNull();
  bk.unmount();

  // Viewer sees read-only feed status and CANNOT Sync now or manage connections!
  render(
    <ShellProvider
      value={{
        company: { ...company, role: "viewer" },
        companies: [company],
        email: "viewer@example.test",
        currentUserId: "user-viewer",
        parties: [],
      }}
    >
      <ConnectedFeeds
        companyId={company.id}
        connections={[connection]}
        connectors={connectors}
        nowIso="2026-04-10T10:05:00.000Z"
      />
    </ShellProvider>,
  );
  expect(screen.getByText("Starling Business")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Connect bank feed" })).toBeNull();
});

it("preserves untouched GBP retry operationId when removing an unrelated EUR balance and keeps picker open when a selected director is archived", async () => {
  const aliceParty = {
    id: "party-alice",
    companyId: company.id,
    kind: "director" as const,
    displayName: "Alice Director",
    linkedUserId: "user-owner",
    archived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const bobParty = {
    id: "party-bob",
    companyId: company.id,
    kind: "director" as const,
    displayName: "Bob Director",
    linkedUserId: null,
    archived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const eurBalanceData: OpeningBalancesData = {
    wallets: [],
    balances: [
      {
        id: "ob-dl-eur",
        accountKind: "director-loan",
        payerUserId: "user-owner",
        partyId: aliceParty.id,
        partyName: aliceParty.displayName,
        currency: "EUR",
        amount: { currency: "EUR", minorUnits: "5000" },
        asOfDate: "2026-04-04",
        revision: 1,
      },
    ],
  };

  // M3: Submit GBP balance (lost response) -> remove unrelated EUR balance -> retry GBP sends identical operationId!
  boundary.save.mockRejectedValueOnce(new Error("Network lost")).mockResolvedValueOnce({
    data: {
      id: "ob-dl-gbp",
      accountKind: "director-loan",
      payerUserId: "user-owner",
      partyId: aliceParty.id,
      partyName: aliceParty.displayName,
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "10000" },
      asOfDate: "2026-04-04",
      revision: 1,
    },
  });
  const renderWithParties = (parties: CompanyParty[], data = eurBalanceData) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties,
      }}
    >
      <OpeningBalancesSettings data={data} supportsDirectorLoan={true} />
    </ShellProvider>
  );

  const view = render(renderWithParties([aliceParty, bobParty]));
  const amountInput = screen.getByLabelText("Opening balance") as HTMLInputElement;
  fireEvent.change(amountInput, { target: { value: "100.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  expect(await screen.findByText(/could not be confirmed/i)).toBeTruthy();

  // Remove the unrelated EUR balance
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledOnce());

  // Retry the untouched GBP draft -> MUST carry the exact same operationId!
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(2));
  expect(boundary.save.mock.calls[0]).toEqual(boundary.save.mock.calls[1]);

  // L1: Select Bob, then Bob becomes archived while Alice (default) remains -> picker stays visible so user can recover!
  const directorSelect = screen.getByLabelText("Director") as HTMLSelectElement;
  fireEvent.change(directorSelect, { target: { value: bobParty.id } });
  view.rerender(
    renderWithParties([aliceParty, { ...bobParty, archived: true }], { wallets: [], balances: [] }),
  );
  expect(screen.getByText(/selected director is no longer active/i)).toBeTruthy();
  const recoveryPicker = screen.getByLabelText("Director") as HTMLSelectElement;
  fireEvent.change(recoveryPicker, { target: { value: aliceParty.id } });
  expect(screen.queryByText(/selected director is no longer active/i)).toBeNull();

  // L1 (empty selection): Start with 2 directors, leave selection empty, refresh to 1 director (who is default) ->
  // picker MUST stay visible so the user can choose Alice instead of getting stranded with a disabled Save button!
  cleanup();
  const emptyView = render(
    renderWithParties(
      [
        { ...aliceParty, linkedUserId: null },
        { ...bobParty, linkedUserId: null },
      ],
      { wallets: [], balances: [] },
    ),
  );
  expect((screen.getByLabelText("Director") as HTMLSelectElement).value).toBe("");
  emptyView.rerender(renderWithParties([aliceParty], { wallets: [], balances: [] }));
  const emptyRecoveryPicker = screen.getByLabelText("Director") as HTMLSelectElement;
  fireEvent.change(emptyRecoveryPicker, { target: { value: aliceParty.id } });
  fireEvent.change(screen.getByLabelText("Opening balance"), { target: { value: "50.00" } });
  expect((screen.getByRole("button", { name: "Save balance" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
});

it("hides write controls in Documents for viewers, closes open editors on demotion, and shows read-only empty copy", () => {
  window.history.replaceState(null, "", "/app/companies/studio/documents?document=rec-1");
  const sampleReceipt = {
    id: "rec-1",
    fileName: "hosting-invoice.pdf",
    contentType: "application/pdf",
    uploadedAt: "2026-04-10T10:00:00.000Z",
    transactionId: "tx-1",
    personalExpenseId: null,
    extracted: {
      source: "pdf-text" as const,
      supplier: "Cloud Host",
      date: "2026-04-10",
      total: { currency: "GBP" as const, minorUnits: "5000" },
    },
  };
  const sampleTx = {
    id: "tx-1",
    transactionId: "bank-tx-1",
    evidenceHash: "hash-tx-1",
    rowNumber: 1,
    provider: "revolut" as const,
    account: "Main GBP",
    type: "CARD_PAYMENT",
    completedDate: "2026-04-10",
    description: "Cloud Host",
    reference: "",
    amount: { currency: "GBP" as const, minorUnits: "-5000" },
    paymentAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    originalAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    fee: { currency: "GBP" as const, minorUnits: "0" },
    balance: { currency: "GBP" as const, minorUnits: "95000" },
    exchangeRate: null,
    importedAt: "2026-04-11T00:00:00.000Z",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: { currency: "GBP" as const, minorUnits: "5000" },
    reviewable: true,
  };
  const renderDocs = (role: "owner" | "viewer", receipts = [sampleReceipt]) => (
    <ShellProvider
      value={{
        company: { ...company, role },
        companies: [company],
        email: `${role}@example.test`,
        currentUserId: `user-${role}`,
        parties: [],
      }}
    >
      <DocumentsScreen receipts={receipts} transactions={[sampleTx]} />
    </ShellProvider>
  );

  // L2: Open metadata editor as owner, then demote to viewer -> Save details MUST disappear immediately!
  const view = render(renderDocs("owner"));
  fireEvent.click(screen.getByRole("button", { name: "Edit details" }));
  expect(screen.getByRole("button", { name: "Save details" })).toBeTruthy();

  view.rerender(renderDocs("viewer"));
  expect(screen.getByRole("link", { name: "Open transaction" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save details" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Upload receipts" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit details" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Re-scan file" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink receipt" })).toBeNull();

  // Empty Documents state for viewers shows read-only copy without upload instructions
  window.history.replaceState(null, "", "/app/companies/studio/documents");
  view.rerender(renderDocs("viewer", []));
  expect(screen.getByText("Receipts uploaded by your team will appear here.")).toBeTruthy();
  expect(screen.queryByText(/Drop PDF, JPG or PNG/i)).toBeNull();
});

it("hides financial write controls across Invoices, TransactionTable, BankRulesPanel and PersonalExpenseDetail for viewers", () => {
  const viewerShell = {
    company: { ...company, role: "viewer" as const },
    companies: [company],
    email: "viewer@example.test",
    currentUserId: "user-viewer",
    parties: [],
  };
  const noopActions = {
    createDraft: vi.fn(),
    saveDraft: vi.fn(),
    issue: vi.fn(),
    saveCustomer: vi.fn(),
    saveSeller: vi.fn(),
    voidInvoice: vi.fn(),
    issueCreditNote: vi.fn(),
  };
  const draftInvoice = {
    id: "inv-1",
    companyId: "studio",
    version: 1,
    number: null,
    shareToken: null,
    voided: null,
    creditNote: null,
    createdAt: "2026-04-10T10:00:00.000Z",
    updatedAt: "2026-04-10T10:00:00.000Z",
    invoice: {
      customer: "Acme Client",
      description: "Design work",
      amount: "100.00",
      currency: "GBP" as const,
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
      seller: {
        name: "Example Studio",
        addressLine1: "1 High St",
        addressLine2: "",
        city: "London",
        postalCode: "SW1A 1AA",
        country: "United Kingdom",
        email: "billing@example.test",
      },
    },
  };

  // Invoices list + draft detail for viewers
  render(
    <ShellProvider value={viewerShell}>
      <InvoicesScreen
        companyId="studio"
        companyName="Example Studio"
        invoices={[draftInvoice]}
        defaults={null}
        selected={undefined}
        selectedInvoice={null}
        actions={noopActions}
      />
      <InvoiceDetail
        record={draftInvoice}
        companyName="Example Studio"
        customers={[]}
        seller={draftInvoice.invoice.seller}
        actions={noopActions}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>,
  );
  expect(screen.queryByRole("link", { name: "New invoice" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review and issue" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();

  // TransactionTable bulk selection hidden for viewers
  cleanup();
  render(
    <ShellProvider value={viewerShell}>
      <TransactionTable
        rows={[
          {
            id: "tx-1",
            transactionId: "bank-tx-1",
            evidenceHash: "hash-tx-1",
            rowNumber: 1,
            provider: "revolut" as const,
            account: "Main GBP",
            type: "CARD_PAYMENT",
            completedDate: "2026-04-10",
            description: "Cloud Host",
            reference: "",
            amount: { currency: "GBP", minorUnits: "-5000" },
            paymentAmount: { currency: "GBP", minorUnits: "-5000" },
            originalAmount: { currency: "GBP", minorUnits: "-5000" },
            fee: { currency: "GBP", minorUnits: "0" },
            balance: { currency: "GBP", minorUnits: "95000" },
            exchangeRate: null,
            importedAt: "2026-04-11T00:00:00.000Z",
            expenseCategory: null,
            expenseCategoryName: null,
            expenseDescription: null,
            expenseAmount: { currency: "GBP", minorUnits: "5000" },
            reviewable: true,
          },
        ]}
        review={true}
        hrefFor={() => "#"}
        dismissDetail={vi.fn()}
        categories={[{ id: "office", name: "Office" }]}
        onRecorded={vi.fn()}
      />
    </ShellProvider>,
  );
  expect(screen.queryAllByRole("checkbox")).toHaveLength(0);

  // BankRulesPanel management hidden for viewers while read-only rule summary stays visible
  cleanup();
  render(
    <ShellProvider value={viewerShell}>
      <BankRulesPanel
        companyId="studio"
        rules={[
          {
            id: "rule-1",
            companyId: "studio",
            name: "Cloud hosting",
            position: 1,
            enabled: true,
            autoApprove: false,
            actionType: "expense",
            matchField: "description",
            matchOperator: "contains",
            matchValue: "Cloud Host",
            accountFilter: null,
            currencyFilter: null,
            minAmountMinor: null,
            maxAmountMinor: null,
            categoryId: "office",
            categoryName: "Office",
            categoryArchived: false,
            vatRateId: null,
            expenseDescription: null,
            createdAt: "2026-04-01T00:00:00.000Z",
            updatedAt: "2026-04-01T00:00:00.000Z",
          },
        ]}
        unreviewedCountByRuleId={new Map()}
        onCreateRule={vi.fn()}
        onEditRule={vi.fn()}
        onChanged={vi.fn()}
      />
    </ShellProvider>,
  );
  expect(screen.getByText("Cloud hosting")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New rule" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();

  // PersonalExpenseDetail reversal and receipt write controls hidden for viewers while read links stay visible
  cleanup();
  render(
    <ShellProvider value={viewerShell}>
      <PersonalExpenseDetail
        companyId="studio"
        expense={{
          id: "pe-1",
          supplier: "Trainline",
          date: "2026-04-10",
          amount: { currency: "GBP", minorUnits: "4200" },
          category: "travel",
          categoryName: "Travel",
          purpose: "Client visit",
          partyId: "party-alice",
          paidByName: "Alice",
          reversal: null,
        }}
        receipts={[
          {
            id: "rec-pe-1",
            fileName: "ticket.pdf",
            contentType: "application/pdf",
            uploadedAt: "2026-04-10T12:00:00.000Z",
            transactionId: null,
            personalExpenseId: "pe-1",
            extracted: null,
          },
        ]}
        onClose={vi.fn()}
      />
    </ShellProvider>,
  );
  expect(screen.getByRole("link", { name: "ticket.pdf" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Reverse expense" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Upload receipt" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink receipt" })).toBeNull();
});

it("gates BankAccountsScreen, CompanySettings and LockDateSettings by role permissions and closes active dialogs on demotion", async () => {
  const viewerShell = {
    company: { ...company, role: "viewer" as const },
    companies: [company],
    email: "viewer@example.test",
    currentUserId: "user-viewer",
    parties: [],
  };
  const bookkeeperShell = {
    company: { ...company, role: "bookkeeper" as const },
    companies: [company],
    email: "bk@example.test",
    currentUserId: "user-bk",
    parties: [],
  };
  const accountantShell = {
    company: { ...company, role: "accountant" as const },
    companies: [company],
    email: "acc@example.test",
    currentUserId: "user-acc",
    parties: [],
  };

  // M3: BankAccountsScreen hides import CTAs for viewers and shows read-only empty copy
  render(
    <ShellProvider value={viewerShell}>
      <BankAccountsScreen companyId="studio" wallets={[]} />
    </ShellProvider>,
  );
  expect(screen.queryByRole("link", { name: "Import statement" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Import Stripe payouts" })).toBeNull();
  expect(screen.getByText("Bank accounts imported by your team will appear here.")).toBeTruthy();

  // M3: CompanySettings is read-only for bookkeepers & accountants (no Save button, disabled fieldset)
  cleanup();
  render(
    <ShellProvider value={bookkeeperShell}>
      <CompanySettings
        companyName="Example Studio"
        businessProfile={{ countryCode: "GB", businessType: "uk-ltd" }}
        seller={null}
        categories={{
          revision: 0,
          items: [
            {
              id: "office",
              name: "Office",
              description: "Office supplies",
              group: "operating",
              archived: false,
            },
          ],
        }}
        save={vi.fn()}
      />
    </ShellProvider>,
  );
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  const companyNameInput = screen.getByLabelText(/Company name on invoices/i) as HTMLInputElement;
  expect(companyNameInput.closest("fieldset")?.disabled).toBe(true);
  expect(companyNameInput.matches(":disabled")).toBe(true);

  // M3: LockDateSettings hides period-lock mutations for bookkeepers while exposing them for accountants
  cleanup();
  const lockInitial = {
    lockDate: "2026-03-31",
    history: [
      {
        id: "ev-1",
        previousLockDate: null,
        newLockDate: "2026-03-31",
        reason: "Quarter close",
        changedAt: "2026-04-02T09:00:00.000Z",
        changedByName: "Alice",
      },
    ],
  };
  const lockView = render(
    <ShellProvider value={bookkeeperShell}>
      <LockDateSettings initial={lockInitial} />
    </ShellProvider>,
  );
  expect(screen.queryByRole("button", { name: /Update lock date/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /Unlock/i })).toBeNull();
  expect(screen.getByText(/Only owners and accountants can change/i)).toBeTruthy();

  lockView.rerender(
    <ShellProvider value={accountantShell}>
      <LockDateSettings initial={lockInitial} />
    </ShellProvider>,
  );
  expect(screen.getByRole("button", { name: /Update lock date/i })).toBeTruthy();

  // M4: Opening a repayment reversal dialog as owner and demoting to viewer immediately closes the dialog
  cleanup();
  txActions.reverseRepayment.mockReset();
  const repaymentRow = {
    id: "tx-rep-1",
    transactionId: "bank-rep-1",
    evidenceHash: "hash-rep-1",
    rowNumber: 1,
    provider: "revolut" as const,
    account: "Main GBP",
    type: "TRANSFER",
    completedDate: "2026-04-10",
    description: "Loan repayment",
    reference: "",
    amount: { currency: "GBP" as const, minorUnits: "-5000" },
    paymentAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    originalAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    fee: { currency: "GBP" as const, minorUnits: "0" },
    balance: { currency: "GBP" as const, minorUnits: "95000" },
    exchangeRate: null,
    importedAt: "2026-04-11T00:00:00.000Z",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: null,
    reviewable: false,
    directorLoanRepayment: true,
    directorLoanRepaymentId: "rep-rec-1",
    directorLoanRepaymentPartyName: "Alice",
  };
  const renderTxDetail = (role: "owner" | "viewer") => (
    <ShellProvider
      value={{
        company: { ...company, role },
        companies: [company],
        email: `${role}@example.test`,
        currentUserId: `user-${role}`,
        parties: [],
      }}
    >
      <ImportedTransactionDetail
        companyId="studio"
        companyName="Example Studio"
        row={repaymentRow}
        categories={[{ id: "office", name: "Office" }]}
        receipts={[]}
        onClose={vi.fn()}
      />
    </ShellProvider>
  );
  const detailView = render(renderTxDetail("owner"));
  fireEvent.click(screen.getByRole("button", { name: "Reverse classification" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  detailView.rerender(renderTxDetail("viewer"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(txActions.reverseRepayment).not.toHaveBeenCalled();

  // L1: DirectorLoanRepaymentDialog keeps director picker visible when empty selection refreshes to 1 director,
  // and invalidates preview when selected director is archived!
  cleanup();
  txActions.previewRepayment.mockResolvedValue({
    data: {
      eligible: true,
      partyId: "party-alice",
      partyName: "Alice",
      before: { currency: "GBP", minorUnits: "10000" },
      repayment: { currency: "GBP", minorUnits: "5000" },
      after: { currency: "GBP", minorUnits: "5000" },
      previewToken: "tok-1",
    },
  });
  const aliceUnlinked = {
    id: "party-alice",
    companyId: "studio",
    kind: "director" as const,
    displayName: "Alice",
    linkedUserId: null,
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const bobUnlinked = {
    id: "party-bob",
    companyId: "studio",
    kind: "director" as const,
    displayName: "Bob",
    linkedUserId: null,
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const renderRepaymentDialog = (parties: CompanyParty[]) => (
    <ShellProvider
      value={{
        company: { ...company, role: "bookkeeper" },
        companies: [company],
        email: "bk@example.test",
        currentUserId: "user-bk",
        parties,
      }}
    >
      <DirectorLoanRepaymentDialog
        companyId="studio"
        companyName="Example Studio"
        row={{ ...repaymentRow, directorLoanRepayment: false, directorLoanRepaymentId: null }}
        onClose={vi.fn()}
        onRecorded={vi.fn()}
        onStale={vi.fn()}
      />
    </ShellProvider>
  );
  const repView = render(renderRepaymentDialog([aliceUnlinked, bobUnlinked]));
  expect((screen.getByLabelText("Director") as HTMLSelectElement).value).toBe("");
  // Refresh down to sole eligible director Alice -> picker stays visible!
  repView.rerender(renderRepaymentDialog([aliceUnlinked]));
  const repPicker = screen.getByLabelText("Director") as HTMLSelectElement;
  fireEvent.change(repPicker, { target: { value: "party-alice" } });
  expect(await screen.findByRole("button", { name: "Confirm repayment" })).toBeTruthy();
  // Archive Alice while Bob is active -> warning shown and Confirm repayment immediately hidden!
  repView.rerender(renderRepaymentDialog([{ ...aliceUnlinked, archived: true }, bobUnlinked]));
  expect(screen.getByText(/selected director is no longer active/i)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Confirm repayment" })).toBeNull();

  // PersonalExpenseDialog confirmation screen preserves payer identity & disables submit if payer is archived!
  cleanup();
  const renderPersonalDialog = (parties: CompanyParty[]) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties,
      }}
    >
      <PersonalExpenseDialog
        companyId="studio"
        companyName="Example Studio"
        categories={[{ id: "office", name: "Office" }]}
        onClose={vi.fn()}
        onRecorded={vi.fn()}
      />
    </ShellProvider>
  );
  const peView = render(renderPersonalDialog([aliceUnlinked, bobUnlinked]));
  fireEvent.change(screen.getByLabelText("Supplier"), { target: { value: "Paper Co" } });
  fireEvent.change(screen.getByLabelText("Paid by"), { target: { value: "party-alice" } });
  fireEvent.change(screen.getByLabelText("Amount paid"), { target: { value: "25.00" } });
  fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "office" } });
  fireEvent.change(screen.getByLabelText("Business purpose"), { target: { value: "Supplies" } });
  fireEvent.click(screen.getByRole("button", { name: "Review expense" }));
  expect(screen.getAllByText(/Alice/i).length).toBeGreaterThan(0);
  // Check consent FIRST so we prove archival itself disables the Record button (not missing consent!)
  const peConsent = screen.getByRole("checkbox") as HTMLInputElement;
  fireEvent.click(peConsent);
  expect(
    (screen.getByRole("button", { name: "Record expense" }) as HTMLButtonElement).disabled,
  ).toBe(false);
  // Archive Alice while confirmation screen is open -> MUST still identify Alice (never "You, from personal funds") & disable Record!
  peView.rerender(renderPersonalDialog([{ ...aliceUnlinked, archived: true }, bobUnlinked]));
  expect(screen.getByText(/selected director is no longer active/i)).toBeTruthy();
  expect(screen.getAllByText(/Alice/i).length).toBeGreaterThan(0);
  expect(screen.queryByText(/You, from personal funds/i)).toBeNull();
  expect(
    (screen.getByRole("button", { name: "Record expense" }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

it("closes open reversal dialogs when a period lock covers the transaction and disables locked director-loan opening saves", () => {
  txActions.reverseRepayment.mockReset();
  const repaymentRow = {
    id: "tx-rep-lock",
    transactionId: "bank-rep-lock",
    evidenceHash: "hash-rep-lock",
    rowNumber: 1,
    provider: "revolut" as const,
    account: "Main GBP",
    type: "TRANSFER",
    completedDate: "2026-04-10",
    description: "Loan repayment",
    reference: "",
    amount: { currency: "GBP" as const, minorUnits: "-5000" },
    paymentAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    originalAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    fee: { currency: "GBP" as const, minorUnits: "0" },
    balance: { currency: "GBP" as const, minorUnits: "95000" },
    exchangeRate: null,
    importedAt: "2026-04-11T00:00:00.000Z",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: null,
    reviewable: false,
    directorLoanRepayment: true,
    directorLoanRepaymentId: "rep-rec-lock",
    directorLoanRepaymentPartyName: "Alice",
  };
  const renderTx = (lockDate: string | null) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <ImportedTransactionDetail
        companyId="studio"
        companyName="Example Studio"
        row={repaymentRow}
        categories={[{ id: "office", name: "Office" }]}
        receipts={[]}
        onClose={vi.fn()}
      />
    </ShellProvider>
  );
  const view = render(renderTx(null));
  fireEvent.click(screen.getByRole("button", { name: "Reverse classification" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  // Apply period lock covering 2026-04-10 -> active reversal dialog closes immediately!
  view.rerender(renderTx("2026-04-30"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(txActions.reverseRepayment).not.toHaveBeenCalled();

  // Director-loan opening balance editor disables Save when the opening date is locked!
  cleanup();
  render(
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate: "2026-04-30" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [
          {
            id: "party-alice",
            companyId: "studio",
            kind: "director",
            displayName: "Alice",
            linkedUserId: "user-owner",
            archived: false,
            createdAt: "2026-04-01T00:00:00.000Z",
          },
        ],
      }}
    >
      <OpeningBalancesSettings
        data={{
          wallets: [],
          balances: [
            {
              id: "ob-dl-locked",
              accountKind: "director-loan",
              payerUserId: "user-owner",
              partyId: "party-alice",
              partyName: "Alice",
              currency: "GBP",
              amount: { currency: "GBP", minorUnits: "10000" },
              asOfDate: "2026-04-15",
              revision: 1,
            },
          ],
        }}
        supportsDirectorLoan={true}
      />
    </ShellProvider>,
  );
  expect((screen.getByRole("button", { name: "Save balance" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});

it("hides Overview and empty Transactions import CTAs for viewers", () => {
  const viewerShell = {
    company: { ...company, role: "viewer" as const },
    companies: [company],
    email: "viewer@example.test",
    currentUserId: "user-viewer",
    parties: [],
  };

  const overviewView = render(
    <ShellProvider value={viewerShell}>
      <CompanyOverview
        summaries={[]}
        wallets={[]}
        performance={[]}
        pendingReviewCount={0}
        overdue={[]}
        events={[]}
        asOf="2026-04-30"
      />
    </ShellProvider>,
  );
  expect(screen.queryByRole("link", { name: "Import statement" })).toBeNull();
  expect(
    screen.getByText("Bank transactions imported by your team will appear here."),
  ).toBeTruthy();

  overviewView.rerender(
    <ShellProvider value={viewerShell}>
      <CompanyOverview
        summaries={[]}
        wallets={[
          {
            provider: "revolut",
            account: "Main GBP",
            currency: "GBP",
            rowCount: 3,
            earliestDate: "2026-04-01",
            latestDate: "2026-04-10",
            latestBalance: { currency: "GBP", minorUnits: "10000" },
            latestBalanceSource: "statement",
          },
        ]}
        performance={[]}
        pendingReviewCount={0}
        overdue={[]}
        events={[]}
        asOf="2026-04-30"
      />
    </ShellProvider>,
  );
  expect(screen.queryByRole("link", { name: "Import statement" })).toBeNull();

  cleanup();
  window.history.replaceState(null, "", "/app/companies/studio/transactions");
  render(
    <ShellProvider value={viewerShell}>
      <TransactionsScreen companyId="studio" transactions={[]} categories={[]} />
    </ShellProvider>,
  );
  expect(screen.queryByRole("link", { name: "Import statement" })).toBeNull();
  expect(
    screen.getByText("Bank transactions imported by your team will appear here."),
  ).toBeTruthy();
});

it("identifies the recorded payer on PersonalReceiptDialog", () => {
  render(
    <PersonalReceiptDialog
      companyId="studio"
      mode="link"
      expense={{
        id: "pe-alice",
        supplier: "Cloud Host",
        date: "2026-04-10",
        amount: { currency: "GBP", minorUnits: "5000" },
        category: "office",
        categoryName: "Office",
        purpose: "Hosting",
        partyId: "party-alice",
        paidByName: "Alice",
        reversal: null,
      }}
      receipt={{
        id: "rec-alice",
        fileName: "host.pdf",
        contentType: "application/pdf",
        uploadedAt: "2026-04-10T10:00:00.000Z",
        transactionId: null,
        personalExpenseId: null,
        extracted: null,
      }}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  expect(screen.getByText("Paid by")).toBeTruthy();
  expect(screen.getByText("Alice")).toBeTruthy();
  expect(screen.getByText(/what the company owes Alice stay the same/i)).toBeTruthy();
});

it("blocks BulkDepositReview confirmations when the chosen director is archived or a selected deposit becomes locked", () => {
  txActions.recordLoans.mockReset();
  const aliceDir: CompanyParty = {
    id: "party-alice",
    companyId: "studio",
    kind: "director",
    displayName: "Alice",
    linkedUserId: null,
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const bobDir: CompanyParty = {
    id: "party-bob",
    companyId: "studio",
    kind: "director",
    displayName: "Bob",
    linkedUserId: null,
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const depositRow1 = {
    id: "tx-dep-1",
    transactionId: "bank-dep-1",
    evidenceHash: "hash-dep-1",
    rowNumber: 1,
    provider: "revolut" as const,
    account: "Main GBP",
    type: "TOPUP",
    completedDate: "2026-04-10",
    description: "Director funding 1",
    reference: "",
    amount: { currency: "GBP" as const, minorUnits: "25000" },
    paymentAmount: { currency: "GBP" as const, minorUnits: "25000" },
    originalAmount: { currency: "GBP" as const, minorUnits: "25000" },
    fee: { currency: "GBP" as const, minorUnits: "0" },
    balance: { currency: "GBP" as const, minorUnits: "125000" },
    exchangeRate: null,
    importedAt: "2026-04-11T00:00:00.000Z",
    expenseCategory: null,
    expenseCategoryName: null,
    expenseDescription: null,
    expenseAmount: null,
    reviewable: false,
    paymentEligible: true,
    directorLoan: false,
    matchedInvoice: null,
  };
  const depositRow2 = {
    ...depositRow1,
    id: "tx-dep-2",
    transactionId: "bank-dep-2",
    evidenceHash: "hash-dep-2",
    rowNumber: 2,
    completedDate: "2026-04-12",
    description: "Director funding 2",
  };
  const renderBulkDeposits = (
    parties: CompanyParty[],
    rows = [depositRow1, depositRow2],
    lockDate: string | null = null,
  ) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties,
      }}
    >
      <BulkDepositReview rows={rows} onRecorded={vi.fn()} onClose={vi.fn()} onBack={vi.fn()} />
    </ShellProvider>
  );
  const bulkView = render(renderBulkDeposits([aliceDir, bobDir]));
  fireEvent.change(screen.getByLabelText("Where did these deposits come from?"), {
    target: { value: "personal" },
  });
  fireEvent.change(screen.getByLabelText("Director"), { target: { value: "party-alice" } });
  fireEvent.click(screen.getByRole("button", { name: /Review 2 deposits/i }));
  fireEvent.click(screen.getByRole("checkbox"));
  expect((screen.getByRole("button", { name: /Record/i }) as HTMLButtonElement).disabled).toBe(
    false,
  );

  // Archive Alice while bulk confirmation dialog is open with consent checked -> blocked & Alice preserved
  bulkView.rerender(renderBulkDeposits([{ ...aliceDir, archived: true }, bobDir]));
  expect(screen.getAllByText(/selected director is no longer active/i).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/Alice/i).length).toBeGreaterThan(0);
  expect((screen.getByRole("button", { name: /Record/i }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole("button", { name: /Record/i }));
  expect(txActions.recordLoans).not.toHaveBeenCalled();

  // Restore Alice, then lock 2026-04-10 (removing depositRow1 from live rows) -> MUST stay blocked!
  bulkView.rerender(renderBulkDeposits([aliceDir, bobDir], [depositRow2], "2026-04-10"));
  expect((screen.getByRole("button", { name: /Record/i }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole("button", { name: /Record/i }));
  expect(txActions.recordLoans).not.toHaveBeenCalled();
});

it("invalidates open PersonalExpenseDialog and InvoiceDetail void confirmations when a period lock arrives", () => {
  personalActions.record.mockReset();
  const aliceParty: CompanyParty = {
    id: "party-alice",
    companyId: "studio",
    kind: "director",
    displayName: "Alice",
    linkedUserId: "user-owner",
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const renderPersonal = (lockDate: string | null) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [aliceParty],
      }}
    >
      <PersonalExpenseDialog
        companyId="studio"
        companyName="Example Studio"
        categories={[{ id: "office", name: "Office" }]}
        onClose={vi.fn()}
        onRecorded={vi.fn()}
      />
    </ShellProvider>
  );
  const peView = render(renderPersonal(null));
  fireEvent.change(screen.getByLabelText("Supplier"), { target: { value: "Paper Co" } });
  fireEvent.change(screen.getByLabelText("Date paid"), { target: { value: "2026-04-10" } });
  fireEvent.change(screen.getByLabelText("Amount paid"), { target: { value: "25.00" } });
  fireEvent.change(screen.getByLabelText("Expense category"), { target: { value: "office" } });
  fireEvent.change(screen.getByLabelText("Business purpose"), { target: { value: "Supplies" } });
  fireEvent.click(screen.getByRole("button", { name: "Review expense" }));
  fireEvent.click(screen.getByRole("checkbox"));
  expect(
    (screen.getByRole("button", { name: "Record expense" }) as HTMLButtonElement).disabled,
  ).toBe(false);

  // Lock books through 2026-04-30 -> Record expense MUST disable and NOT invoke action!
  peView.rerender(renderPersonal("2026-04-30"));
  expect(
    (screen.getByRole("button", { name: "Record expense" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Record expense" }));
  expect(personalActions.record).not.toHaveBeenCalled();

  // InvoiceDetail void dialog closes immediately when a period lock covers the invoice issue date!
  cleanup();
  const voidInvoice = vi.fn();
  const issuedInvoice = {
    id: "inv-issued-1",
    companyId: "studio",
    version: 2,
    number: "INV-0001",
    shareToken: "tok-1",
    voided: null,
    creditNote: null,
    createdAt: "2026-04-10T10:00:00.000Z",
    updatedAt: "2026-04-10T10:00:00.000Z",
    invoice: {
      customer: "Acme Client",
      description: "Design work",
      amount: "100.00",
      currency: "GBP" as const,
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
      issuedAt: "2026-04-10T10:00:00.000Z",
      seller: {
        name: "Example Studio",
        addressLine1: "1 High St",
        addressLine2: "",
        city: "London",
        postalCode: "SW1A 1AA",
        country: "United Kingdom",
        email: "billing@example.test",
      },
    },
  };
  const renderInvoice = (lockDate: string | null) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <InvoiceDetail
        record={issuedInvoice}
        companyName="Example Studio"
        customers={[]}
        seller={issuedInvoice.invoice.seller}
        actions={{
          saveDraft: vi.fn(),
          issue: vi.fn(),
          saveCustomer: vi.fn(),
          voidInvoice,
          issueCreditNote: vi.fn(),
        }}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>
  );
  const invView = render(renderInvoice(null));
  fireEvent.click(screen.getByRole("button", { name: "Void invoice" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  invView.rerender(renderInvoice("2026-04-30"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(voidInvoice).not.toHaveBeenCalled();
});

it("retains successful wallet and director-loan opening-balance mutations when refreshed server props are delayed", async () => {
  // M2: Wallet save £200 (rev 2) -> £250 (rev 3) WITHOUT prop refresh MUST keep "250.00" and submit expectedRevision 3 next!
  boundary.save
    .mockResolvedValueOnce({
      data: {
        id: "ob-wallet-1",
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: { currency: "GBP", minorUnits: "25000" },
        asOfDate: "2026-04-04",
        revision: 3,
      },
    })
    .mockResolvedValueOnce({
      data: {
        id: "ob-wallet-1",
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: { currency: "GBP", minorUnits: "27500" },
        asOfDate: "2026-04-04",
        revision: 4,
      },
    });
  const walletView = render(
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <OpeningBalancesSettings data={makeData(2, "20000")} supportsDirectorLoan={false} />
    </ShellProvider>,
  );
  const walletInput = screen.getByLabelText("Opening balance (GBP)") as HTMLInputElement;
  fireEvent.change(walletInput, { target: { value: "250.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));
  expect(walletInput.value).toBe("250.00");

  fireEvent.change(walletInput, { target: { value: "275.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(2));
  expect(boundary.save.mock.calls[1]?.[1]).toMatchObject({
    expectedId: "ob-wallet-1",
    expectedRevision: 3,
    amount: "275.00",
  });

  // Delayed intermediate refresh (rev 3) arriving AFTER rev 4 was acknowledged MUST NOT overwrite rev 4!
  walletView.rerender(
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <OpeningBalancesSettings data={makeData(3, "25000")} supportsDirectorLoan={false} />
    </ShellProvider>,
  );
  expect(walletInput.value).toBe("275.00");

  // Removing wallet WITHOUT prop refresh keeps input cleared and hides Remove button!
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledWith("studio", "ob-wallet-1", 4));
  expect(walletInput.value).toBe("");
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
});

it("retains acknowledged director-loan saves across currency switches and uses the latest revision for immediate removal", async () => {
  boundary.save.mockReset();
  boundary.remove.mockReset();
  boundary.remove.mockResolvedValue({ success: true });
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-dl-1",
      accountKind: "director-loan",
      payerUserId: "user-owner",
      partyId: "party-alice",
      partyName: "Alice",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "15000" },
      asOfDate: "2026-04-04",
      revision: 2,
    },
  });
  render(
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [
          {
            id: "party-alice",
            companyId: "studio",
            kind: "director",
            displayName: "Alice",
            linkedUserId: "user-owner",
            archived: false,
            createdAt: "2026-04-01T00:00:00.000Z",
          },
        ],
      }}
    >
      <OpeningBalancesSettings
        data={{
          wallets: [],
          balances: [
            {
              id: "ob-dl-1",
              accountKind: "director-loan",
              payerUserId: "user-owner",
              partyId: "party-alice",
              partyName: "Alice",
              currency: "GBP",
              amount: { currency: "GBP", minorUnits: "10000" },
              asOfDate: "2026-04-04",
              revision: 1,
            },
          ],
        }}
        supportsDirectorLoan={true}
      />
    </ShellProvider>,
  );
  const dlInput = screen.getByLabelText("Opening balance") as HTMLInputElement;
  fireEvent.change(dlInput, { target: { value: "150.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));
  expect(dlInput.value).toBe("150.00");

  // Switch GBP -> EUR -> GBP while stale rev 1 props remain mounted -> MUST retain acknowledged £150!
  const currencySelect = screen.getByLabelText("Currency") as HTMLSelectElement;
  fireEvent.change(currencySelect, { target: { value: "EUR" } });
  fireEvent.change(currencySelect, { target: { value: "GBP" } });
  expect(dlInput.value).toBe("150.00");

  // Immediate Remove MUST submit acknowledged revision 2 (NOT stale prop revision 1)!
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledWith("studio", "ob-dl-1", 2));
});

it("blocks BulkCategoryChange confirmation when a selected expense becomes locked", () => {
  txActions.changeCategories.mockReset();
  const expRow1 = {
    id: "tx-cat-1",
    transactionId: "bank-cat-1",
    evidenceHash: "hash-cat-1",
    rowNumber: 1,
    provider: "revolut" as const,
    account: "Main GBP",
    type: "CARD_PAYMENT",
    completedDate: "2026-04-10",
    description: "Host 1",
    reference: "",
    amount: { currency: "GBP" as const, minorUnits: "-5000" },
    paymentAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    originalAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    fee: { currency: "GBP" as const, minorUnits: "0" },
    balance: { currency: "GBP" as const, minorUnits: "95000" },
    exchangeRate: null,
    importedAt: "2026-04-11T00:00:00.000Z",
    expenseCategory: "office",
    expenseCategoryName: "Office",
    expenseCategoryRevision: 0,
    expenseApprovalGeneration: 1,
    expenseDescription: null,
    expenseAmount: { currency: "GBP" as const, minorUnits: "5000" },
    reviewable: true,
  };
  const expRow2 = { ...expRow1, id: "tx-cat-2", completedDate: "2026-04-12" };
  const renderCatDialog = (rows = [expRow1, expRow2], lockDate: string | null = null) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <CategoryChangeDialog
        companyId="studio"
        companyName="Example Studio"
        rows={rows}
        category={{ id: "payroll", name: "Payroll" }}
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onStale={vi.fn()}
      />
    </ShellProvider>
  );
  const catView = render(renderCatDialog());
  fireEvent.click(screen.getByRole("checkbox"));
  expect(
    (screen.getByRole("button", { name: "Change category" }) as HTMLButtonElement).disabled,
  ).toBe(false);
  catView.rerender(renderCatDialog([expRow2], "2026-04-10"));
  expect(screen.queryByRole("button", { name: "Change category" })).toBeNull();
  expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
  expect(txActions.changeCategories).not.toHaveBeenCalled();
});

it("invalidates CategoryChangeDialog when a refreshed expense advances approval generation", () => {
  txActions.changeCategories.mockReset();
  const baseRow = {
    id: "tx-gen-1",
    transactionId: "bank-gen-1",
    evidenceHash: "hash-gen-1",
    rowNumber: 1,
    provider: "revolut" as const,
    account: "Main GBP",
    type: "CARD_PAYMENT",
    completedDate: "2026-04-10",
    description: "Host 1",
    reference: "",
    amount: { currency: "GBP" as const, minorUnits: "-5000" },
    paymentAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    originalAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    fee: { currency: "GBP" as const, minorUnits: "0" },
    balance: { currency: "GBP" as const, minorUnits: "95000" },
    exchangeRate: null,
    importedAt: "2026-04-11T00:00:00.000Z",
    expenseCategory: "office",
    expenseCategoryName: "Office",
    expenseCategoryRevision: 0,
    expenseApprovalGeneration: 1,
    expenseDescription: null,
    expenseAmount: { currency: "GBP" as const, minorUnits: "5000" },
    reviewable: true,
  };
  const renderCatDialog = (generation: number) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate: null },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <CategoryChangeDialog
        companyId="studio"
        companyName="Example Studio"
        rows={[{ ...baseRow, expenseApprovalGeneration: generation }]}
        category={{ id: "payroll", name: "Payroll" }}
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onStale={vi.fn()}
      />
    </ShellProvider>
  );
  const view = render(renderCatDialog(1));
  fireEvent.click(screen.getByRole("checkbox"));
  expect(
    (screen.getByRole("button", { name: "Change category" }) as HTMLButtonElement).disabled,
  ).toBe(false);
  view.rerender(renderCatDialog(2));
  expect(screen.queryByRole("button", { name: "Change category" })).toBeNull();
  expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
  expect(txActions.changeCategories).not.toHaveBeenCalled();
});

it("blocks InvoiceDetail credit-note confirmation when its chosen date becomes locked", () => {
  const issueCreditNote = vi.fn();
  const issuedInvoice = {
    id: "inv-cn-1",
    companyId: "studio",
    version: 2,
    number: "INV-0002",
    shareToken: "tok-cn",
    voided: null,
    creditNote: null,
    createdAt: "2026-04-10T10:00:00.000Z",
    updatedAt: "2026-04-10T10:00:00.000Z",
    invoice: {
      customer: "Acme Client",
      description: "Design",
      amount: "100.00",
      currency: "GBP" as const,
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
      issuedAt: "2026-04-10T10:00:00.000Z",
      seller: {
        name: "Example Studio",
        addressLine1: "1 High St",
        addressLine2: "",
        city: "London",
        postalCode: "SW1A 1AA",
        country: "United Kingdom",
        email: "billing@example.test",
      },
    },
  };
  const renderCreditInvoice = (lockDate: string | null) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <InvoiceDetail
        record={issuedInvoice}
        companyName="Example Studio"
        customers={[]}
        seller={issuedInvoice.invoice.seller}
        actions={{
          saveDraft: vi.fn(),
          issue: vi.fn(),
          saveCustomer: vi.fn(),
          voidInvoice: vi.fn(),
          issueCreditNote,
        }}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>
  );
  const cnView = render(renderCreditInvoice(null));
  fireEvent.click(screen.getByRole("button", { name: "Issue credit note" }));
  fireEvent.change(screen.getByLabelText("Credit note date"), { target: { value: "2026-04-19" } });
  fireEvent.change(screen.getByLabelText("Reason for credit note"), {
    target: { value: "Discount" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
  const dialog = screen.getByRole("dialog");
  expect(
    (within(dialog).getByRole("button", { name: "Issue credit note" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  cnView.rerender(renderCreditInvoice("2026-04-30"));
  const confirmCnBtn = within(screen.getByRole("dialog")).getByRole("button", {
    name: "Issue credit note",
  }) as HTMLButtonElement;
  expect(confirmCnBtn.disabled).toBe(true);
  fireEvent.click(confirmCnBtn);
  expect(issueCreditNote).not.toHaveBeenCalled();
});

it("closes an open InvoiceDetail credit-note confirmation when the invoice refreshes into a voided state", () => {
  const issueCreditNote = vi.fn();
  const baseInvoice = {
    id: "inv-cn-void",
    companyId: "studio",
    version: 2,
    number: "INV-0003",
    shareToken: "tok-cn-void",
    voided: null as { voidedAt: string; voidedByName: string; reason: string } | null,
    creditNote: null,
    createdAt: "2026-04-10T10:00:00.000Z",
    updatedAt: "2026-04-10T10:00:00.000Z",
    invoice: {
      customer: "Acme Client",
      description: "Design",
      amount: "100.00",
      currency: "GBP" as const,
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
      issuedAt: "2026-04-10T10:00:00.000Z",
      seller: {
        name: "Example Studio",
        addressLine1: "1 High St",
        addressLine2: "",
        city: "London",
        postalCode: "SW1A 1AA",
        country: "United Kingdom",
        email: "billing@example.test",
      },
    },
  };
  const renderInvoice = (record: typeof baseInvoice) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate: null },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <InvoiceDetail
        record={record}
        companyName="Example Studio"
        customers={[]}
        seller={baseInvoice.invoice.seller}
        actions={{
          saveDraft: vi.fn(),
          issue: vi.fn(),
          saveCustomer: vi.fn(),
          voidInvoice: vi.fn(),
          issueCreditNote,
        }}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>
  );
  const view = render(renderInvoice(baseInvoice));
  fireEvent.click(screen.getByRole("button", { name: "Issue credit note" }));
  fireEvent.change(screen.getByLabelText("Reason for credit note"), {
    target: { value: "Discount" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByRole("dialog")).toBeTruthy();

  view.rerender(
    renderInvoice({
      ...baseInvoice,
      version: 3,
      voided: {
        voidedAt: "2026-04-15T10:00:00.000Z",
        voidedByName: "Owner",
        reason: "Voided in another tab",
      },
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(issueCreditNote).not.toHaveBeenCalled();
});

it("blocks creating a new wallet opening balance on a locked date", () => {
  boundary.save.mockReset();
  render(
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate: "2026-04-04" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <OpeningBalancesSettings
        data={{ wallets: [wallet], balances: [] }}
        supportsDirectorLoan={false}
      />
    </ShellProvider>,
  );
  fireEvent.change(screen.getByLabelText("Opening balance (GBP)"), { target: { value: "200.00" } });
  const saveWalletBtn = screen.getByRole("button", { name: "Save balance" }) as HTMLButtonElement;
  expect(saveWalletBtn.disabled).toBe(true);
  fireEvent.click(saveWalletBtn);
  expect(boundary.save).not.toHaveBeenCalled();
});

it("keeps wallet opening balance at revision 3 when a delayed revision 2 arrives after catch-up", async () => {
  boundary.save.mockReset();
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-wallet-1",
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "25000" },
      asOfDate: "2026-04-04",
      revision: 3,
    },
  });
  const renderWallet = (revision: number, minorUnits: string) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <OpeningBalancesSettings data={makeData(revision, minorUnits)} supportsDirectorLoan={false} />
    </ShellProvider>
  );
  const view = render(renderWallet(2, "20000"));
  const input = screen.getByLabelText("Opening balance (GBP)") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "250.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("250.00");

  // Props catch up to revision 3, then an out-of-order delayed revision 2 arrives.
  view.rerender(renderWallet(3, "25000"));
  expect(input.value).toBe("250.00");
  view.rerender(renderWallet(2, "20000"));
  expect(input.value).toBe("250.00");
});

it("keeps recreated wallet opening balance when pre-removal stale props arrive", async () => {
  boundary.save.mockReset();
  boundary.remove.mockReset();
  boundary.remove.mockResolvedValueOnce({ success: true });
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-wallet-2",
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "30000" },
      asOfDate: "2026-04-04",
      revision: 1,
    },
  });
  const renderWallet = (data: OpeningBalancesData) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <OpeningBalancesSettings data={data} supportsDirectorLoan={false} />
    </ShellProvider>
  );
  const staleData = makeData(1, "20000");
  const view = render(renderWallet(staleData));
  const input = screen.getByLabelText("Opening balance (GBP)") as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledWith("studio", "ob-wallet-1", 1));
  expect(input.value).toBe("");

  // Recreate £300 under new ID before server props refresh.
  fireEvent.change(input, { target: { value: "300.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("300.00");

  // Re-render with obsolete pre-removal props (ob-wallet-1 £200) -> MUST keep £300!
  view.rerender(renderWallet(makeData(1, "20000")));
  expect(input.value).toBe("300.00");
});

it("keeps director-loan opening balance at revision 3 when a delayed revision 2 arrives after catch-up", async () => {
  boundary.save.mockReset();
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-dl-1",
      accountKind: "director-loan",
      payerUserId: "user-owner",
      partyId: "party-alice",
      partyName: "Alice",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "25000" },
      asOfDate: "2026-04-04",
      revision: 3,
    },
  });
  const aliceParty = {
    id: "party-alice",
    companyId: "studio",
    kind: "director" as const,
    displayName: "Alice",
    linkedUserId: "user-owner",
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const renderDl = (revision: number, minorUnits: string) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [aliceParty],
      }}
    >
      <OpeningBalancesSettings
        data={{
          wallets: [],
          balances: [
            {
              id: "ob-dl-1",
              accountKind: "director-loan",
              payerUserId: "user-owner",
              partyId: "party-alice",
              partyName: "Alice",
              currency: "GBP",
              amount: { currency: "GBP", minorUnits },
              asOfDate: "2026-04-04",
              revision,
            },
          ],
        }}
        supportsDirectorLoan={true}
      />
    </ShellProvider>
  );
  const view = render(renderDl(2, "20000"));
  const input = screen.getByLabelText("Opening balance") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "250.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("250.00");

  view.rerender(renderDl(3, "25000"));
  expect(input.value).toBe("250.00");
  view.rerender(renderDl(2, "20000"));
  expect(input.value).toBe("250.00");
});

it("keeps recreated director-loan opening balance when pre-removal stale props arrive", async () => {
  boundary.save.mockReset();
  boundary.remove.mockReset();
  boundary.remove.mockResolvedValueOnce({ success: true });
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-dl-2",
      accountKind: "director-loan",
      payerUserId: "user-owner",
      partyId: "party-alice",
      partyName: "Alice",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "30000" },
      asOfDate: "2026-04-04",
      revision: 1,
    },
  });
  const aliceParty = {
    id: "party-alice",
    companyId: "studio",
    kind: "director" as const,
    displayName: "Alice",
    linkedUserId: "user-owner",
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const renderDl = (balances: OpeningBalancesData["balances"]) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [aliceParty],
      }}
    >
      <OpeningBalancesSettings data={{ wallets: [], balances }} supportsDirectorLoan={true} />
    </ShellProvider>
  );
  const oldBalance = {
    id: "ob-dl-1",
    accountKind: "director-loan" as const,
    payerUserId: "user-owner",
    partyId: "party-alice",
    partyName: "Alice",
    currency: "GBP" as const,
    amount: { currency: "GBP" as const, minorUnits: "20000" },
    asOfDate: "2026-04-04",
    revision: 1,
  };
  const view = render(renderDl([oldBalance]));
  const input = screen.getByLabelText("Opening balance") as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledWith("studio", "ob-dl-1", 1));
  expect(input.value).toBe("");

  fireEvent.change(input, { target: { value: "300.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("300.00");

  // Stale props still containing removed ob-dl-1 (£200) MUST NOT overwrite ob-dl-2 (£300)!
  view.rerender(renderDl([{ ...oldBalance }]));
  expect(input.value).toBe("300.00");
});

it("keeps wallet opening balance at £300 across versioned delayed absence, unseen older IDs, and accepts real remote deletion", async () => {
  boundary.save.mockReset();
  boundary.remove.mockReset();
  boundary.remove.mockResolvedValueOnce({ success: true, snapshotVersion: 2 });
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-wallet-2",
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "30000" },
      asOfDate: "2026-04-04",
      revision: 1,
      snapshotVersion: 3,
    },
  });
  const renderWallet = (data: OpeningBalancesData) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <OpeningBalancesSettings data={data} supportsDirectorLoan={false} />
    </ShellProvider>
  );
  const v3Balance = {
    id: "ob-wallet-2",
    accountKind: "wallet" as const,
    provider: "revolut",
    account: "Main GBP",
    currency: "GBP" as const,
    amount: { currency: "GBP" as const, minorUnits: "30000" },
    asOfDate: "2026-04-04",
    revision: 1,
  };
  const view = render(renderWallet({ ...makeData(1, "20000"), snapshotVersion: 1 }));
  const input = screen.getByLabelText("Opening balance (GBP)") as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledTimes(1));
  fireEvent.change(input, { target: { value: "300.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));

  // Catch up to v3 (£300), then deliver delayed v2 (empty) and delayed v0 (unseen older ID £100), then v3 again.
  view.rerender(renderWallet({ wallets: [wallet], balances: [v3Balance], snapshotVersion: 3 }));
  expect(input.value).toBe("300.00");
  view.rerender(renderWallet({ wallets: [wallet], balances: [], snapshotVersion: 2 }));
  expect(input.value).toBe("300.00");
  view.rerender(
    renderWallet({
      wallets: [wallet],
      balances: [
        {
          ...v3Balance,
          id: "ob-wallet-0",
          amount: { currency: "GBP", minorUnits: "10000" },
        },
      ],
      snapshotVersion: 0,
    }),
  );
  expect(input.value).toBe("300.00");
  view.rerender(renderWallet({ wallets: [wallet], balances: [v3Balance], snapshotVersion: 3 }));
  expect(input.value).toBe("300.00");

  // Real remote deletion (v4 > v3) MUST cleanly clear the balance!
  view.rerender(renderWallet({ wallets: [wallet], balances: [], snapshotVersion: 4 }));
  expect(input.value).toBe("");
});

it("recovers unversioned wallet and director-loan balances on final refresh after delayed absence or unseen older ID", async () => {
  boundary.save.mockReset();
  boundary.remove.mockReset();
  boundary.remove.mockResolvedValue({ success: true });
  boundary.save
    .mockResolvedValueOnce({
      data: {
        id: "ob-wallet-2",
        accountKind: "wallet",
        provider: "revolut",
        account: "Main GBP",
        currency: "GBP",
        amount: { currency: "GBP", minorUnits: "30000" },
        asOfDate: "2026-04-04",
        revision: 1,
      },
    })
    .mockResolvedValueOnce({
      data: {
        id: "ob-dl-2",
        accountKind: "director-loan",
        payerUserId: "user-owner",
        partyId: "party-alice",
        partyName: "Alice",
        currency: "GBP",
        amount: { currency: "GBP", minorUnits: "30000" },
        asOfDate: "2026-04-04",
        revision: 1,
      },
    });
  const aliceParty = {
    id: "party-alice",
    companyId: "studio",
    kind: "director" as const,
    displayName: "Alice",
    linkedUserId: "user-owner",
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const w300 = {
    id: "ob-wallet-2",
    accountKind: "wallet" as const,
    provider: "revolut",
    account: "Main GBP",
    currency: "GBP" as const,
    amount: { currency: "GBP" as const, minorUnits: "30000" },
    asOfDate: "2026-04-04",
    revision: 1,
  };
  const w100 = {
    ...w300,
    id: "ob-wallet-0",
    amount: { currency: "GBP" as const, minorUnits: "10000" },
  };
  const dl200 = {
    id: "ob-dl-1",
    accountKind: "director-loan" as const,
    payerUserId: "user-owner",
    partyId: "party-alice",
    partyName: "Alice",
    currency: "GBP" as const,
    amount: { currency: "GBP" as const, minorUnits: "20000" },
    asOfDate: "2026-04-04",
    revision: 1,
  };
  const dl300 = {
    ...dl200,
    id: "ob-dl-2",
    amount: { currency: "GBP" as const, minorUnits: "30000" },
  };
  const dl100 = {
    ...dl200,
    id: "ob-dl-0",
    amount: { currency: "GBP" as const, minorUnits: "10000" },
  };
  const renderBoth = (balances: OpeningBalancesData["balances"]) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [aliceParty],
      }}
    >
      <OpeningBalancesSettings data={{ wallets: [wallet], balances }} supportsDirectorLoan={true} />
    </ShellProvider>
  );
  const initialWallet = makeData(1, "20000").balances[0];
  if (!initialWallet) throw new Error("expected initial wallet");
  const view = render(renderBoth([initialWallet, dl200]));
  const walletInput = screen.getByLabelText("Opening balance (GBP)") as HTMLInputElement;
  const dlInput = screen.getByLabelText("Opening balance") as HTMLInputElement;
  const initialRemoveButtons = screen.getAllByRole("button", { name: "Remove" });
  const walletRemoveButton = initialRemoveButtons[0];
  if (!walletRemoveButton) throw new Error("expected wallet remove button");
  fireEvent.click(walletRemoveButton);
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledTimes(1));
  fireEvent.change(walletInput, { target: { value: "300.00" } });
  const walletSaveButton = screen.getAllByRole("button", { name: "Save balance" })[0];
  if (!walletSaveButton) throw new Error("expected wallet save button");
  fireEvent.click(walletSaveButton);
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));

  const dlRemoveButton = screen.getAllByRole("button", { name: "Remove" })[1];
  if (!dlRemoveButton) throw new Error("expected director loan remove button");
  fireEvent.click(dlRemoveButton);
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledTimes(2));
  fireEvent.change(dlInput, { target: { value: "300.00" } });
  const dlSaveButton = screen.getAllByRole("button", { name: "Save balance" })[1];
  if (!dlSaveButton) throw new Error("expected director loan save button");
  fireEvent.click(dlSaveButton);
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(2));

  // Catch up to £300, then deliver delayed empty snapshot, then final £300 -> both MUST recover to £300!
  view.rerender(renderBoth([w300, dl300]));
  expect(walletInput.value).toBe("300.00");
  expect(dlInput.value).toBe("300.00");
  view.rerender(renderBoth([]));
  view.rerender(renderBoth([w300, dl300]));
  expect(walletInput.value).toBe("300.00");
  expect(dlInput.value).toBe("300.00");

  // Deliver delayed unseen older ID £100, then final £300 -> both MUST recover to £300!
  view.rerender(renderBoth([w100, dl100]));
  view.rerender(renderBoth([w300, dl300]));
  expect(walletInput.value).toBe("300.00");
  expect(dlInput.value).toBe("300.00");
});

it("keeps director-loan opening balance at £300 across versioned delayed absence, unseen older IDs, and accepts real remote deletion", async () => {
  boundary.save.mockReset();
  boundary.remove.mockReset();
  boundary.remove.mockResolvedValueOnce({ success: true, snapshotVersion: 2 });
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-dl-2",
      accountKind: "director-loan",
      payerUserId: "user-owner",
      partyId: "party-alice",
      partyName: "Alice",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "30000" },
      asOfDate: "2026-04-04",
      revision: 1,
      snapshotVersion: 3,
    },
  });
  const aliceParty = {
    id: "party-alice",
    companyId: "studio",
    kind: "director" as const,
    displayName: "Alice",
    linkedUserId: "user-owner",
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const renderDl = (data: OpeningBalancesData) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [aliceParty],
      }}
    >
      <OpeningBalancesSettings data={data} supportsDirectorLoan={true} />
    </ShellProvider>
  );
  const oldBalance = {
    id: "ob-dl-1",
    accountKind: "director-loan" as const,
    payerUserId: "user-owner",
    partyId: "party-alice",
    partyName: "Alice",
    currency: "GBP" as const,
    amount: { currency: "GBP" as const, minorUnits: "20000" },
    asOfDate: "2026-04-04",
    revision: 1,
  };
  const newBalance = {
    ...oldBalance,
    id: "ob-dl-2",
    amount: { currency: "GBP" as const, minorUnits: "30000" },
  };
  const view = render(renderDl({ wallets: [], balances: [oldBalance], snapshotVersion: 1 }));
  const input = screen.getByLabelText("Opening balance") as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(boundary.remove).toHaveBeenCalledTimes(1));
  fireEvent.change(input, { target: { value: "300.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));

  view.rerender(renderDl({ wallets: [], balances: [newBalance], snapshotVersion: 3 }));
  expect(input.value).toBe("300.00");
  view.rerender(renderDl({ wallets: [], balances: [], snapshotVersion: 2 }));
  expect(input.value).toBe("300.00");
  view.rerender(
    renderDl({
      wallets: [],
      balances: [
        {
          ...oldBalance,
          id: "ob-dl-0",
          amount: { currency: "GBP", minorUnits: "10000" },
        },
      ],
      snapshotVersion: 0,
    }),
  );
  expect(input.value).toBe("300.00");
  view.rerender(renderDl({ wallets: [], balances: [newBalance], snapshotVersion: 3 }));
  expect(input.value).toBe("300.00");

  // Real remote deletion (v4 > v3) MUST cleanly clear the balance!
  view.rerender(renderDl({ wallets: [], balances: [], snapshotVersion: 4 }));
  expect(input.value).toBe("");
});

it("keeps CategoryChangeDialog permanently blocked and clears consent if a delayed generation 1 arrives after generation 2", () => {
  txActions.changeCategories.mockReset();
  const baseRow = {
    id: "tx-gen-sticky",
    transactionId: "bank-gen-sticky",
    evidenceHash: "hash-gen-sticky",
    rowNumber: 1,
    provider: "revolut" as const,
    account: "Main GBP",
    type: "CARD_PAYMENT",
    completedDate: "2026-04-10",
    description: "Host 1",
    reference: "",
    amount: { currency: "GBP" as const, minorUnits: "-5000" },
    paymentAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    originalAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    fee: { currency: "GBP" as const, minorUnits: "0" },
    balance: { currency: "GBP" as const, minorUnits: "95000" },
    exchangeRate: null,
    importedAt: "2026-04-11T00:00:00.000Z",
    expenseCategory: "office",
    expenseCategoryName: "Office",
    expenseCategoryRevision: 0,
    expenseApprovalGeneration: 1,
    expenseDescription: null,
    expenseAmount: { currency: "GBP" as const, minorUnits: "5000" },
    reviewable: true,
  };
  const renderCatDialog = (generation: number) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate: null },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <CategoryChangeDialog
        companyId="studio"
        companyName="Example Studio"
        rows={[{ ...baseRow, expenseApprovalGeneration: generation }]}
        category={{ id: "payroll", name: "Payroll" }}
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onStale={vi.fn()}
      />
    </ShellProvider>
  );
  const view = render(renderCatDialog(1));
  const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(true);

  // Generation 2 arrives -> invalidates and clears consent; delayed generation 1 arrives -> MUST stay blocked!
  view.rerender(renderCatDialog(2));
  view.rerender(renderCatDialog(1));
  expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Change category" })).toBeNull();
  expect(screen.getByRole("status")).toBeTruthy();
  expect(txActions.changeCategories).not.toHaveBeenCalled();
});

it("keeps InvoiceDetail credit-note confirmation closed and cleared if a delayed issued snapshot arrives after same-version voiding", () => {
  const issueCreditNote = vi.fn();
  const baseInvoice = {
    id: "inv-cn-sticky-void",
    companyId: "studio",
    version: 2,
    number: "INV-0004",
    shareToken: "tok-cn-sticky",
    voided: null as { voidedAt: string; voidedByName: string; reason: string } | null,
    creditNote: null,
    createdAt: "2026-04-10T10:00:00.000Z",
    updatedAt: "2026-04-10T10:00:00.000Z",
    invoice: {
      customer: "Acme Client",
      description: "Design",
      amount: "100.00",
      currency: "GBP" as const,
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
      issuedAt: "2026-04-10T10:00:00.000Z",
      seller: {
        name: "Example Studio",
        addressLine1: "1 High St",
        addressLine2: "",
        city: "London",
        postalCode: "SW1A 1AA",
        country: "United Kingdom",
        email: "billing@example.test",
      },
    },
  };
  const renderInvoice = (record: typeof baseInvoice) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate: null },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <InvoiceDetail
        record={record}
        companyName="Example Studio"
        customers={[]}
        seller={baseInvoice.invoice.seller}
        actions={{
          saveDraft: vi.fn(),
          issue: vi.fn(),
          saveCustomer: vi.fn(),
          voidInvoice: vi.fn(),
          issueCreditNote,
        }}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>
  );
  const view = render(renderInvoice(baseInvoice));
  fireEvent.click(screen.getByRole("button", { name: "Issue credit note" }));
  fireEvent.change(screen.getByLabelText("Reason for credit note"), {
    target: { value: "Discount" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByRole("dialog")).toBeTruthy();

  // Same-version voiding closes & clears dialog; delayed earlier issued snapshot MUST NOT reopen it!
  view.rerender(
    renderInvoice({
      ...baseInvoice,
      voided: {
        voidedAt: "2026-04-15T10:00:00.000Z",
        voidedByName: "Owner",
        reason: "Voided",
      },
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(renderInvoice(baseInvoice));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(issueCreditNote).not.toHaveBeenCalled();
});

it("accepts a remote wallet deletion at a strictly newer snapshotVersion even if the intermediate local save refresh was skipped", async () => {
  boundary.save.mockReset();
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-wallet-new",
      accountKind: "wallet",
      provider: "revolut",
      account: "Main GBP",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "30000" },
      asOfDate: "2026-04-04",
      revision: 1,
      snapshotVersion: 3,
    },
  });
  const renderWallet = (data: OpeningBalancesData) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <OpeningBalancesSettings data={data} supportsDirectorLoan={false} />
    </ShellProvider>
  );
  const view = render(renderWallet({ wallets: [wallet], balances: [], snapshotVersion: 2 }));
  const input = screen.getByLabelText("Opening balance (GBP)") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "300.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("300.00");

  // Skip intermediate v3 catch-up refresh completely; deliver v4 remote deletion directly!
  view.rerender(renderWallet({ wallets: [wallet], balances: [], snapshotVersion: 4 }));
  expect(input.value).toBe("");
});

it("accepts a remote director-loan deletion at a strictly newer snapshotVersion even if the intermediate local save refresh was skipped", async () => {
  boundary.save.mockReset();
  boundary.save.mockResolvedValueOnce({
    data: {
      id: "ob-dl-new",
      accountKind: "director-loan",
      payerUserId: "user-owner",
      partyId: "party-alice",
      partyName: "Alice",
      currency: "GBP",
      amount: { currency: "GBP", minorUnits: "30000" },
      asOfDate: "2026-04-04",
      revision: 1,
      snapshotVersion: 3,
    },
  });
  const aliceParty = {
    id: "party-alice",
    companyId: "studio",
    kind: "director" as const,
    displayName: "Alice",
    linkedUserId: "user-owner",
    archived: false,
    createdAt: "2026-04-01T00:00:00.000Z",
  };
  const renderDl = (data: OpeningBalancesData) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner" },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [aliceParty],
      }}
    >
      <OpeningBalancesSettings data={data} supportsDirectorLoan={true} />
    </ShellProvider>
  );
  const view = render(renderDl({ wallets: [], balances: [], snapshotVersion: 2 }));
  const input = screen.getByLabelText("Opening balance") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "300.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save balance" }));
  await waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("300.00");

  // Skip intermediate v3 catch-up refresh completely; deliver v4 remote deletion directly!
  view.rerender(renderDl({ wallets: [], balances: [], snapshotVersion: 4 }));
  expect(input.value).toBe("");
});

it("clears InvoiceDetail credit-note consent when a lock covers the chosen date so a delayed unlocked snapshot cannot submit without reconfirmation", () => {
  const issueCreditNote = vi.fn();
  const issuedInvoice = {
    id: "inv-cn-lock-consent",
    companyId: "studio",
    version: 2,
    number: "INV-0005",
    shareToken: "tok-cn-lock",
    voided: null,
    creditNote: null,
    createdAt: "2026-04-10T10:00:00.000Z",
    updatedAt: "2026-04-10T10:00:00.000Z",
    invoice: {
      customer: "Acme Client",
      description: "Design",
      amount: "100.00",
      currency: "GBP" as const,
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
      issuedAt: "2026-04-10T10:00:00.000Z",
      seller: {
        name: "Example Studio",
        addressLine1: "1 High St",
        addressLine2: "",
        city: "London",
        postalCode: "SW1A 1AA",
        country: "United Kingdom",
        email: "billing@example.test",
      },
    },
  };
  const renderInvoice = (lockDate: string | null) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <InvoiceDetail
        record={issuedInvoice}
        companyName="Example Studio"
        customers={[]}
        seller={issuedInvoice.invoice.seller}
        actions={{
          saveDraft: vi.fn(),
          issue: vi.fn(),
          saveCustomer: vi.fn(),
          voidInvoice: vi.fn(),
          issueCreditNote,
        }}
        onSaved={vi.fn()}
        onCustomerSaved={vi.fn()}
        onCancelNew={vi.fn()}
      />
    </ShellProvider>
  );
  const view = render(renderInvoice(null));
  fireEvent.click(screen.getByRole("button", { name: "Issue credit note" }));
  fireEvent.change(screen.getByLabelText("Credit note date"), { target: { value: "2026-04-19" } });
  fireEvent.change(screen.getByLabelText("Reason for credit note"), {
    target: { value: "Discount" },
  });
  const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(true);

  // Lock covers selected date -> consent cleared and button disabled; user can still edit date!
  view.rerender(renderInvoice("2026-04-30"));
  expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect((screen.getByLabelText("Credit note date") as HTMLInputElement).disabled).toBe(false);

  // Delayed earlier unlocked snapshot arrives -> consent MUST stay cleared and confirm button disabled!
  view.rerender(renderInvoice(null));
  expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  const confirmBtn = within(screen.getByRole("dialog")).getByRole("button", {
    name: "Issue credit note",
  }) as HTMLButtonElement;
  expect(confirmBtn.disabled).toBe(true);
  fireEvent.click(confirmBtn);
  expect(issueCreditNote).not.toHaveBeenCalled();
});

it("keeps CategoryChangeDialog permanently stale when an in-flight non-stale error resolves after generation invalidation", async () => {
  let resolveAction!: (value: { error: string; stale?: boolean }) => void;
  txActions.changeCategories.mockReset();
  txActions.changeCategories.mockImplementationOnce(
    () =>
      new Promise<{ error: string; stale?: boolean }>((resolve) => {
        resolveAction = resolve;
      }),
  );
  const baseRow = {
    id: "tx-gen-deferred",
    transactionId: "bank-gen-deferred",
    evidenceHash: "hash-gen-deferred",
    rowNumber: 1,
    provider: "revolut" as const,
    account: "Main GBP",
    type: "CARD_PAYMENT",
    completedDate: "2026-04-10",
    description: "Host 1",
    reference: "",
    amount: { currency: "GBP" as const, minorUnits: "-5000" },
    paymentAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    originalAmount: { currency: "GBP" as const, minorUnits: "-5000" },
    fee: { currency: "GBP" as const, minorUnits: "0" },
    balance: { currency: "GBP" as const, minorUnits: "95000" },
    exchangeRate: null,
    importedAt: "2026-04-11T00:00:00.000Z",
    expenseCategory: "office",
    expenseCategoryName: "Office",
    expenseCategoryRevision: 0,
    expenseApprovalGeneration: 1,
    expenseDescription: null,
    expenseAmount: { currency: "GBP" as const, minorUnits: "5000" },
    reviewable: true,
  };
  const renderCatDialog = (generation: number) => (
    <ShellProvider
      value={{
        company: { ...company, role: "owner", lockDate: null },
        companies: [company],
        email: "owner@example.test",
        currentUserId: "user-owner",
        parties: [],
      }}
    >
      <CategoryChangeDialog
        companyId="studio"
        companyName="Example Studio"
        rows={[{ ...baseRow, expenseApprovalGeneration: generation }]}
        category={{ id: "payroll", name: "Payroll" }}
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onStale={vi.fn()}
      />
    </ShellProvider>
  );
  const view = render(renderCatDialog(1));
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Change category" }));
  expect(txActions.changeCategories).toHaveBeenCalledTimes(1);

  // Refresh to generation 2, then receive delayed generation 1, THEN resolve the pending non-stale error!
  view.rerender(renderCatDialog(2));
  view.rerender(renderCatDialog(1));
  resolveAction({ error: "Temporary network error" });
  await waitFor(() => expect(screen.getByText("Temporary network error")).toBeTruthy());

  // Stale invalidation MUST stay monotonic: consent remains unchecked & disabled, button stays gone!
  expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Change category" })).toBeNull();
});
