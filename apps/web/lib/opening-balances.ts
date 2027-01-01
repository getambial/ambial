import type { Currency, SerializedMoney } from "@ambial/core/money";

export type OpeningBalance =
  | {
      id: string;
      walletId?: string;
      accountKind: "wallet";
      provider: string;
      account: string;
      currency: Currency;
      amount: SerializedMoney;
      asOfDate: string;
      revision: number;
      snapshotVersion?: number;
    }
  | {
      id: string;
      accountKind: "director-loan";
      /** Linked user at the time the opening balance was saved, or `null` for non-user parties. */
      payerUserId: string | null;
      partyId: string;
      partyName?: string;
      currency: Currency;
      amount: SerializedMoney;
      asOfDate: string;
      revision: number;
      snapshotVersion?: number;
    };

export type SuggestedWalletOpening = {
  walletId?: string;
  provider: string;
  account: string;
  currency: Currency;
  earliestDate: string;
  impliedOpening: SerializedMoney | null;
  sources?: Array<{ provider: string; account: string }>;
};

export type OpeningBalancesData = {
  balances: OpeningBalance[];
  wallets: SuggestedWalletOpening[];
  /** Authoritative monotonic server counter incremented on every opening-balance save or delete. */
  snapshotVersion?: number;
};

export type SaveOpeningBalanceInput =
  | {
      accountKind: "wallet";
      walletId?: string;
      provider: string;
      account: string;
      currency: Currency;
      amount: string;
      asOfDate: string;
      /** Immutable ID of the existing opening balance being updated, or `null` when creating one. */
      expectedId?: string | null;
      /** Current revision when replacing an existing opening balance, or `null` when creating one. */
      expectedRevision?: number | null;
      /** Durable per-attempt operation ID so identical retries succeed idempotently. */
      operationId: string;
    }
  | {
      accountKind: "director-loan";
      currency: Currency;
      amount: string;
      asOfDate: string;
      partyId?: string;
      /** Immutable ID of the existing opening balance being updated, or `null` when creating one. */
      expectedId?: string | null;
      /** Current revision when replacing an existing opening balance, or `null` when creating one. */
      expectedRevision?: number | null;
      /** Durable per-attempt operation ID so identical retries succeed idempotently. */
      operationId: string;
    };
