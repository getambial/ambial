import type { Currency } from "@ambial/core/money";

export type WalletSourceRef = {
  provider: string;
  accountName: string;
  currency: Currency;
};

export type CompanyWallet = {
  id: string;
  name: string;
  currency: Currency;
  archived: boolean;
  sources: WalletSourceRef[];
};

export type LinkWalletSourceInput = {
  targetWalletId: string;
  provider: string;
  accountName: string;
  currency: Currency;
  /** Optional optimistic concurrency guard: current wallet ID owning this source before relinking. */
  expectedSourceWalletId?: string;
};
