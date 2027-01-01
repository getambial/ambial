import { describe, expect, it, vi } from "vitest";
import type { ImportedWallet } from "@/lib/statement-import";

vi.mock("@/app/app/companies/[companyId]/bank-accounts/wallet-actions", () => ({
  linkWalletSourceAction: vi.fn(),
  renameWalletAction: vi.fn(),
}));

import { formatLinkableWalletOptionLabel } from "./wallet-management-controls";

function wallet(overrides: Partial<ImportedWallet>): ImportedWallet {
  return {
    walletId: "wal_1",
    provider: "csv",
    account: "Main",
    currency: "GBP",
    rowCount: 12,
    earliestDate: "2026-01-01",
    latestDate: "2026-01-31",
    latestBalance: { currency: "GBP", minorUnits: "10000" },
    sources: [{ provider: "csv", account: "Old CSV Account" }],
    ...overrides,
  };
}

describe("formatLinkableWalletOptionLabel", () => {
  it("distinguishes identically named wallets using original source account names and date ranges", () => {
    const first = formatLinkableWalletOptionLabel(
      wallet({
        walletId: "wal_1",
        account: "Main",
        earliestDate: "2026-01-01",
        latestDate: "2026-01-31",
        sources: [{ provider: "csv", account: "Barclays 2026 Q1" }],
      }),
      true,
    );
    const second = formatLinkableWalletOptionLabel(
      wallet({
        walletId: "wal_2",
        account: "Main",
        earliestDate: "2026-02-01",
        latestDate: "2026-02-28",
        sources: [{ provider: "csv", account: "Starling Export" }],
      }),
      true,
    );

    expect(first).not.toBe(second);
    expect(first).toContain("Barclays 2026 Q1");
    expect(first).toContain("1 Jan 2026 to 31 Jan 2026");
    expect(second).toContain("Starling Export");
    expect(second).toContain("1 Feb 2026 to 28 Feb 2026");
  });

  it("omits redundant source name when unique and unchanged, and labels empty wallets clearly", () => {
    const unchanged = formatLinkableWalletOptionLabel(
      wallet({
        account: "Starling Business",
        provider: "starling",
        rowCount: 0,
        earliestDate: null,
        latestDate: null,
        sources: [{ provider: "starling", account: "Starling Business" }],
      }),
      false,
    );
    expect(unchanged).toBe("Starling Business (Starling Bank · GBP · no transactions)");
  });
});
