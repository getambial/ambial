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
    | "credit-note"
    | "invoice-payment"
    | "customer-refund"
    | "expense-refund"
    | "other-income"
    | "dividend"
    | "owner-capital"
    | "owner-drawings"
    | "tax-payment"
    | "tax-control-payment"
    | "tax-control-refund"
    | "opening-cash"
    | "opening-overdraft"
    | "opening-director-payable"
    | "opening-director-receivable"
    | "processor-payout-net";
  amount: SerializedMoney;
  /**
   * Optional indirect tax component (e.g. VAT/GST) included in `amount` for `invoice`,
   * `credit-note`, `bank-expense`, `personal-expense`, and `expense-refund` events. When positive,
   * the tax portion posts to `tax-payable` / `tax-receivable` and only the net portion affects
   * `earnings`.
   */
  taxAmount?: SerializedMoney;
  customerId?: string;
  payerId?: string;
  walletId?: string;
  source: {
    kind: "transaction" | "invoice" | "personal-expense" | "opening-balance";
    id: string;
    label: string;
    date: string;
  };
};

/**
 * Single-currency balance sheet account line with signed contributing source entries.
 * Note: `owner-drawings` carries negative contra-equity amounts so total equity sums
 * `owner-capital + owner-drawings + earnings` directly without extra negation.
 */
export type BalanceLine = {
  account:
    | "cash"
    | "receivables"
    | "director-receivable"
    | "tax-receivable"
    | "director-payable"
    | "tax-payable"
    | "customer-credits"
    | "owner-capital"
    | "owner-drawings"
    | "earnings"
    | "overdraft";
  amount: SerializedMoney;
  entries: { source: BalanceEvent["source"]; amount: SerializedMoney }[];
};

const TAX_SPLIT_KINDS = new Set<BalanceEvent["kind"]>([
  "invoice",
  "credit-note",
  "bank-expense",
  "personal-expense",
  "expense-refund",
]);

type Contribution = { source: BalanceEvent["source"]; minorUnits: bigint };
type Balance = { minorUnits: bigint; entries: Contribution[] };

export function balanceSheet(events: readonly BalanceEvent[], currency: Currency): BalanceLine[] {
  createMoney(0n, currency);
  const wallets = new Map<string | undefined, Balance>();
  const directors = new Map<string | undefined, Balance>();
  const receivables = new Map<string | undefined, Balance>();
  const taxControl = emptyBalance();
  const ownerCapital = emptyBalance();
  const ownerDrawings = emptyBalance();
  const earnings = emptyBalance();

  for (const event of events) {
    const amount = deserializeMoney(event.amount);
    if (amount.currency !== currency) {
      throw new TypeError("Balance sheet events must use the requested currency");
    }
    if (amount.minorUnits <= 0n) {
      throw new RangeError("Balance sheet event amounts must be positive");
    }
    let taxMinor = 0n;
    if (event.taxAmount !== undefined) {
      if (!TAX_SPLIT_KINDS.has(event.kind)) {
        throw new TypeError(
          "Balance sheet tax amounts are only supported on invoice, credit-note, expense and refund events",
        );
      }
      const tax = deserializeMoney(event.taxAmount);
      if (tax.currency !== currency) {
        throw new TypeError("Balance sheet tax amounts must use the requested currency");
      }
      if (tax.minorUnits < 0n || tax.minorUnits > amount.minorUnits) {
        throw new RangeError("Balance sheet tax amount must be between zero and the event amount");
      }
      taxMinor = tax.minorUnits;
    }
    const netMinor = amount.minorUnits - taxMinor;
    const addUnits = (balance: Balance, units: bigint) => {
      balance.minorUnits += units;
      balance.entries.push({ source: { ...event.source }, minorUnits: units });
    };
    const add = (balance: Balance, sign = 1n) => addUnits(balance, sign * amount.minorUnits);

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
        if (netMinor > 0n) addUnits(earnings, -netMinor);
        if (taxMinor > 0n) addUnits(taxControl, -taxMinor);
        break;
      case "personal-expense":
        add(groupBalance(directors, event.payerId));
        if (netMinor > 0n) addUnits(earnings, -netMinor);
        if (taxMinor > 0n) addUnits(taxControl, -taxMinor);
        break;
      case "invoice":
        add(groupBalance(receivables, event.customerId));
        if (netMinor > 0n) addUnits(earnings, netMinor);
        if (taxMinor > 0n) addUnits(taxControl, taxMinor);
        break;
      case "credit-note":
        add(groupBalance(receivables, event.customerId), -1n);
        if (netMinor > 0n) addUnits(earnings, -netMinor);
        if (taxMinor > 0n) addUnits(taxControl, -taxMinor);
        break;
      case "invoice-payment":
        add(groupBalance(wallets, event.walletId));
        add(groupBalance(receivables, event.customerId), -1n);
        break;
      case "customer-refund":
        add(groupBalance(wallets, event.walletId), -1n);
        add(groupBalance(receivables, event.customerId));
        break;
      case "expense-refund":
        add(groupBalance(wallets, event.walletId));
        if (netMinor > 0n) addUnits(earnings, netMinor);
        if (taxMinor > 0n) addUnits(taxControl, taxMinor);
        break;
      case "other-income":
        add(groupBalance(wallets, event.walletId));
        add(earnings);
        break;
      case "dividend":
      case "tax-payment":
        add(groupBalance(wallets, event.walletId), -1n);
        add(earnings, -1n);
        break;
      case "owner-capital":
        add(groupBalance(wallets, event.walletId));
        add(ownerCapital);
        break;
      case "owner-drawings":
        add(groupBalance(wallets, event.walletId), -1n);
        add(ownerDrawings, -1n);
        break;
      case "tax-control-payment":
        add(groupBalance(wallets, event.walletId), -1n);
        add(taxControl, -1n);
        break;
      case "tax-control-refund":
        add(groupBalance(wallets, event.walletId));
        add(taxControl);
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
      case "processor-payout-net":
        add(groupBalance(wallets, event.walletId));
        add(earnings);
        break;
      default:
        throw new TypeError("Unsupported balance sheet event kind");
    }
  }

  const cash = emptyBalance();
  const overdraft = emptyBalance();
  const receivablesAsset = emptyBalance();
  const customerCredits = emptyBalance();
  const directorReceivable = emptyBalance();
  const directorPayable = emptyBalance();
  const taxReceivable = emptyBalance();
  const taxPayable = emptyBalance();
  for (const wallet of wallets.values()) splitBalance(wallet, cash, overdraft);
  for (const customer of receivables.values()) {
    splitBalance(customer, receivablesAsset, customerCredits);
  }
  for (const director of directors.values()) {
    splitBalance(director, directorPayable, directorReceivable);
  }
  if (taxControl.entries.length > 0) {
    splitBalance(taxControl, taxPayable, taxReceivable);
  }

  const balances: [BalanceLine["account"], Balance][] = [
    ["cash", cash],
    ["receivables", receivablesAsset],
    ["director-receivable", directorReceivable],
    ["tax-receivable", taxReceivable],
    ["director-payable", directorPayable],
    ["tax-payable", taxPayable],
    ["customer-credits", customerCredits],
    ["owner-capital", ownerCapital],
    ["owner-drawings", ownerDrawings],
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

// Negative wallet balances (overdraft), negative receivables (customer credits owed), negative
// director balances (owed by director), and negative tax control balances (tax receivable) move
// to the opposite side of the balance sheet, so their signed contributions flip to stay positive.
function splitBalance(balance: Balance, positive: Balance, negative: Balance) {
  const sign = balance.minorUnits < 0n ? -1n : 1n;
  const target = sign === 1n ? positive : negative;
  target.minorUnits += sign * balance.minorUnits;
  for (const { source, minorUnits } of balance.entries) {
    target.entries.push({ source, minorUnits: sign * minorUnits });
  }
}
