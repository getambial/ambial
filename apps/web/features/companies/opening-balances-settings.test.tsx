// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpeningBalancesData } from "@/lib/opening-balances";
import type { CompanyParty } from "@/lib/parties";
import { ConnectedFeeds } from "../bank-accounts/connected-feeds";
import { DocumentsScreen } from "../documents/documents-screen";
import { ShellProvider } from "../shell/shell-context";
import { OpeningBalancesSettings } from "./opening-balances-settings";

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
vi.mock("@/app/app/companies/[companyId]/transactions/personal-expense-actions", () => ({
  recordPersonalExpenseAction: vi.fn(),
  attachPersonalReceiptAction: vi.fn(),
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
        provider: "revolut",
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
      provider: "revolut",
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
});

it("hides receipt upload, editing and unlinking controls in Documents for viewers while preserving read access", () => {
  window.history.replaceState(null, "", "/app/companies/studio/documents?document=rec-1");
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
      <DocumentsScreen
        receipts={[
          {
            id: "rec-1",
            fileName: "hosting-invoice.pdf",
            contentType: "application/pdf",
            uploadedAt: "2026-04-10T10:00:00.000Z",
            transactionId: "tx-1",
            personalExpenseId: null,
            extracted: {
              source: "pdf-text",
              supplier: "Cloud Host",
              date: "2026-04-10",
              total: { currency: "GBP", minorUnits: "5000" },
            },
          },
        ]}
        transactions={[
          {
            id: "tx-1",
            transactionId: "bank-tx-1",
            evidenceHash: "hash-tx-1",
            rowNumber: 1,
            provider: "revolut",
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
      />
    </ShellProvider>,
  );

  expect(screen.getByRole("link", { name: "Open transaction" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Upload receipts" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit details" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Rescan file" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink receipt" })).toBeNull();
});
