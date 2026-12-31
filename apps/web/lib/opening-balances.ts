import type { Currency, SerializedMoney } from "@ambial/core/money";

export type OpeningBalance =
  | {
      id: string;
      accountKind: "wallet";
      provider: string;
      account: string;
      currency: Currency;
      amount: SerializedMoney;
      asOfDate: string;
      revision: number;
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
    };

export type SuggestedWalletOpening = {
  provider: string;
  account: string;
  currency: Currency;
  earliestDate: string;
  impliedOpening: SerializedMoney | null;
};

export type OpeningBalancesData = {
  balances: OpeningBalance[];
  wallets: SuggestedWalletOpening[];
};

export type SaveOpeningBalanceInput =
  | {
      accountKind: "wallet";
      provider: string;
      account: string;
      currency: Currency;
      amount: string;
      asOfDate: string;
      /** Current revision when replacing an existing opening balance, or `null` when creating one. */
      expectedRevision?: number | null;
    }
  | {
      accountKind: "director-loan";
      currency: Currency;
      amount: string;
      asOfDate: string;
      partyId?: string;
      /** Current revision when replacing an existing opening balance, or `null` when creating one. */
      expectedRevision?: number | null;
    };
