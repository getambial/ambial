import {
  type Currency,
  createMoney,
  deserializeMoney,
  type SerializedMoney,
  serializeMoney,
} from "../money/index.ts";

export type BalanceEvent = {
  kind:
    | "advance"
    | "repayment"
    | "bank-expense"
    | "personal-expense"
    | "invoice"
    | "invoice-payment"
    | "expense-refund"
    | "other-income"
    | "dividend"
    | "tax-payment"
    | "opening-cash"
    | "opening-overdraft"
    | "opening-director-payable"
    | "opening-director-receivable"
    | "stripe-payout-net";
  amount: SerializedMoney;
  payerId?: string;
  walletId?: string;
  source: {
    kind: "transaction" | "invoice" | "personal-expense" | "opening-balance";
    id: string;
    label: string;
    date: string;
  };
};

export type BalanceLine = {
  account:
    | "cash"
    | "receivables"
    | "director-receivable"
    | "director-payable"
    | "earnings"
    | "overdraft";
  amount: SerializedMoney;
  entries: { source: BalanceEvent["source"]; amount: SerializedMoney }[];
};

type Contribution = { source: BalanceEvent["source"]; minorUnits: bigint };
type Balance = { minorUnits: bigint; entries: Contribution[] };

export function balanceSheet(events: readonly BalanceEvent[], currency: Currency): BalanceLine[] {
  createMoney(0n, currency);
  const wallets = new Map<string | undefined, Balance>();
  const directors = new Map<string | undefined, Balance>();
  const receivables = emptyBalance();
  const earnings = emptyBalance();

  for (const event of events) {
    const amount = deserializeMoney(event.amount);
    if (amount.currency !== currency) {
      throw new TypeError("Balance sheet events must use the requested currency");
    }
    if (amount.minorUnits <= 0n) {
      throw new RangeError("Balance sheet event amounts must be positive");
    }
    const add = (balance: Balance, sign = 1n) => {
      const minorUnits = sign * amount.minorUnits;
      balance.minorUnits += minorUnits;
      balance.entries.push({ source: { ...event.source }, minorUnits });
    };
    switch (event.kind) {
      case "advance":
        add(groupBalance(wallets, event.walletId));
        add(groupBalance(directors, event.payerId));
        break;
      case "repayment":
        add(groupBalance(wallets, event.walletId), -1n);
        add(groupBalance(directors, event.payerId), -1n);
        break;
      case "bank-expense":
        add(groupBalance(wallets, event.walletId), -1n);
        add(earnings, -1n);
        break;
      case "personal-expense":
        add(groupBalance(directors, event.payerId));
        add(earnings, -1n);
        break;
      case "invoice":
        add(receivables);
        add(earnings);
        break;
      case "invoice-payment":
        add(groupBalance(wallets, event.walletId));
        add(receivables, -1n);
        break;
      case "expense-refund":
      case "other-income":
        add(groupBalance(wallets, event.walletId));
        add(earnings);
        break;
      case "dividend":
      case "tax-payment":
        add(groupBalance(wallets, event.walletId), -1n);
        add(earnings, -1n);
        break;
      case "opening-cash":
        add(groupBalance(wallets, event.walletId));
        add(earnings);
        break;
      case "opening-overdraft":
        add(groupBalance(wallets, event.walletId), -1n);
        add(earnings, -1n);
        break;
      case "opening-director-payable":
        add(groupBalance(directors, event.payerId));
        add(earnings, -1n);
        break;
      case "opening-director-receivable":
        add(groupBalance(directors, event.payerId), -1n);
        add(earnings);
        break;
      case "stripe-payout-net":
        add(groupBalance(wallets, event.walletId));
        add(earnings);
        break;
      default:
        throw new TypeError("Unsupported balance sheet event kind");
    }
  }

  const cash = emptyBalance();
  const overdraft = emptyBalance();
  const directorReceivable = emptyBalance();
  const directorPayable = emptyBalance();
  for (const wallet of wallets.values()) splitBalance(wallet, cash, overdraft);
  for (const director of directors.values()) {
    splitBalance(director, directorPayable, directorReceivable);
  }

  const balances: [BalanceLine["account"], Balance][] = [
    ["cash", cash],
    ["receivables", receivables],
    ["director-receivable", directorReceivable],
    ["director-payable", directorPayable],
    ["earnings", earnings],
    ["overdraft", overdraft],
  ];
  const money = (minorUnits: bigint) => serializeMoney(createMoney(minorUnits, currency));
  return balances
    .filter(([, balance]) => balance.entries.length > 0)
    .map(([account, balance]) => ({
      account,
      amount: money(balance.minorUnits),
      entries: balance.entries.map(({ source, minorUnits }) => ({
        source,
        amount: money(minorUnits),
      })),
    }));
}

function emptyBalance(): Balance {
  return { minorUnits: 0n, entries: [] };
}

function groupBalance(groups: Map<string | undefined, Balance>, id: string | undefined) {
  let balance = groups.get(id);
  if (!balance) {
    balance = emptyBalance();
    groups.set(id, balance);
  }
  return balance;
}

// Negative wallet balances (overdraft) and negative director balances (owed by director) move to the
// opposite side of the balance sheet, so their signed contributions flip to stay positive on that side.
function splitBalance(balance: Balance, positive: Balance, negative: Balance) {
  const sign = balance.minorUnits < 0n ? -1n : 1n;
  const target = sign === 1n ? positive : negative;
  target.minorUnits += sign * balance.minorUnits;
  for (const { source, minorUnits } of balance.entries) {
    target.entries.push({ source, minorUnits: sign * minorUnits });
  }
}
