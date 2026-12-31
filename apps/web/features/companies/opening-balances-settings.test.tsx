// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpeningBalancesData } from "@/lib/opening-balances";
import { ShellProvider } from "../shell/shell-context";
import { OpeningBalancesSettings } from "./opening-balances-settings";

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
  useRouter: () => ({ refresh: boundary.refresh }),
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
