import {
  type AccountInput,
  type ChartOfAccounts,
  createChartOfAccounts,
} from "@ambial/core/ledger";

function freezeAccounts(accounts: readonly AccountInput[]): readonly AccountInput[] {
  return Object.freeze(accounts.map((account) => Object.freeze({ ...account })));
}

/**
 * Default account definitions for a UK private company limited by shares (FRS 105 / FRS 102).
 */
export const ukLtdAccounts: readonly AccountInput[] = freezeAccounts([
  // Assets (1000-1999)
  { id: "bank-gbp", code: "1000", name: "Bank account (GBP)", type: "asset", currency: "GBP" },
  { id: "accounts-receivable", code: "1100", name: "Accounts receivable", type: "asset" },
  { id: "prepayments", code: "1200", name: "Prepayments", type: "asset" },
  { id: "computer-equipment", code: "1500", name: "Computer and office equipment", type: "asset" },
  {
    id: "accumulated-depreciation",
    code: "1510",
    name: "Accumulated depreciation",
    type: "asset",
    normalBalance: "credit",
  },
  { id: "fx-clearing", code: "1990", name: "Foreign exchange clearing", type: "asset" },

  // Liabilities (2000-2999)
  { id: "accounts-payable", code: "2000", name: "Accounts payable", type: "liability" },
  { id: "accruals", code: "2100", name: "Accruals", type: "liability" },
  { id: "vat-control", code: "2200", name: "VAT control account", type: "liability" },
  { id: "corporation-tax", code: "2210", name: "Corporation Tax payable", type: "liability" },
  {
    id: "paye-nic",
    code: "2220",
    name: "PAYE and National Insurance payable",
    type: "liability",
  },
  { id: "director-loan", code: "2300", name: "Director's loan account", type: "liability" },

  // Equity (3000-3999)
  { id: "share-capital", code: "3000", name: "Called-up share capital", type: "equity" },
  { id: "retained-earnings", code: "3100", name: "Retained earnings", type: "equity" },
  {
    id: "dividends",
    code: "3200",
    name: "Dividends declared",
    type: "equity",
    normalBalance: "debit",
  },

  // Income (4000-4999)
  { id: "sales", code: "4000", name: "Sales revenue", type: "income" },
  {
    id: "sales-discounts",
    code: "4010",
    name: "Sales discounts and refunds",
    type: "income",
    normalBalance: "debit",
  },
  { id: "other-income", code: "4900", name: "Bank interest and other income", type: "income" },

  // Expenses (5000-5999)
  { id: "cost-of-sales", code: "5000", name: "Cost of sales", type: "expense" },
  { id: "software-hosting", code: "5100", name: "Software and hosting", type: "expense" },
  {
    id: "bank-payment-fees",
    code: "5200",
    name: "Bank and payment processing fees",
    type: "expense",
  },
  { id: "travel-subsistence", code: "5300", name: "Travel and subsistence", type: "expense" },
  { id: "accountancy-legal", code: "5400", name: "Accountancy and legal fees", type: "expense" },
  { id: "office-rent", code: "5500", name: "Office, rent and utilities", type: "expense" },
  { id: "marketing", code: "5600", name: "Marketing and advertising", type: "expense" },
  { id: "payroll", code: "5700", name: "Director's salary and payroll", type: "expense" },
  { id: "depreciation", code: "5800", name: "Depreciation", type: "expense" },
  { id: "fx-gain-loss", code: "5900", name: "Foreign exchange gain or loss", type: "expense" },
  {
    id: "corporation-tax-expense",
    code: "5950",
    name: "Corporation Tax charge",
    type: "expense",
  },
]);

/**
 * Default account definitions for a UK sole trader (aligned with HMRC SA103 Self Assessment).
 */
export const ukSoleTraderAccounts: readonly AccountInput[] = freezeAccounts([
  // Assets (1000-1999)
  {
    id: "bank-gbp",
    code: "1000",
    name: "Business bank account (GBP)",
    type: "asset",
    currency: "GBP",
  },
  { id: "accounts-receivable", code: "1100", name: "Accounts receivable", type: "asset" },
  { id: "prepayments", code: "1200", name: "Prepayments", type: "asset" },
  { id: "equipment", code: "1500", name: "Equipment and tools", type: "asset" },
  {
    id: "accumulated-depreciation",
    code: "1510",
    name: "Accumulated depreciation",
    type: "asset",
    normalBalance: "credit",
  },
  { id: "fx-clearing", code: "1990", name: "Foreign exchange clearing", type: "asset" },

  // Liabilities (2000-2999)
  { id: "accounts-payable", code: "2000", name: "Accounts payable", type: "liability" },
  { id: "accruals", code: "2100", name: "Accruals", type: "liability" },
  { id: "vat-control", code: "2200", name: "VAT control account", type: "liability" },

  // Equity (3000-3999)
  { id: "owner-capital", code: "3000", name: "Owner's capital introduced", type: "equity" },
  { id: "retained-earnings", code: "3100", name: "Retained earnings", type: "equity" },
  {
    id: "owner-drawings",
    code: "3200",
    name: "Owner's drawings",
    type: "equity",
    normalBalance: "debit",
  },

  // Income (4000-4999)
  { id: "sales", code: "4000", name: "Turnover and sales", type: "income" },
  {
    id: "sales-discounts",
    code: "4010",
    name: "Sales discounts and refunds",
    type: "income",
    normalBalance: "debit",
  },
  { id: "other-income", code: "4900", name: "Other business income", type: "income" },

  // Expenses (5000-5999, SA103 aligned)
  { id: "cost-of-sales", code: "5000", name: "Cost of goods bought for resale", type: "expense" },
  { id: "software-hosting", code: "5100", name: "Software, phone and internet", type: "expense" },
  {
    id: "bank-payment-fees",
    code: "5200",
    name: "Bank and payment processing charges",
    type: "expense",
  },
  { id: "travel-subsistence", code: "5300", name: "Car, van and travel expenses", type: "expense" },
  {
    id: "accountancy-legal",
    code: "5400",
    name: "Accountancy, legal and professional fees",
    type: "expense",
  },
  { id: "office-rent", code: "5500", name: "Rent, rates, power and insurance", type: "expense" },
  { id: "marketing", code: "5600", name: "Advertising and business marketing", type: "expense" },
  { id: "depreciation", code: "5800", name: "Depreciation", type: "expense" },
  { id: "fx-gain-loss", code: "5900", name: "Foreign exchange gain or loss", type: "expense" },
]);

export function ukLtdChartOfAccounts(): ChartOfAccounts {
  return createChartOfAccounts(ukLtdAccounts);
}

export function ukSoleTraderChartOfAccounts(): ChartOfAccounts {
  return createChartOfAccounts(ukSoleTraderAccounts);
}
