import "server-only";

import type { ApplyBankRuleBatchInput, BankRule, BankRuleInput } from "../../lib/bank-rules";
import { getDatabase } from "../database";
import { bankRuleStore } from "./store";

export { applyAutoApproveBankRules, BankRuleError, bankRuleStore } from "./store";

function store() {
  return bankRuleStore(getDatabase());
}

export function listBankRules(userId: string, companyId: string): Promise<BankRule[]> {
  return store().listBankRules(userId, companyId);
}

export function createBankRule(
  userId: string,
  companyId: string,
  input: BankRuleInput,
): Promise<BankRule> {
  return store().createBankRule(userId, companyId, input);
}

export function updateBankRule(
  userId: string,
  companyId: string,
  ruleId: string,
  input: BankRuleInput,
): Promise<BankRule> {
  return store().updateBankRule(userId, companyId, ruleId, input);
}

export function deleteBankRule(userId: string, companyId: string, ruleId: string): Promise<void> {
  return store().deleteBankRule(userId, companyId, ruleId);
}

export function reorderBankRules(
  userId: string,
  companyId: string,
  orderedRuleIds: readonly string[],
): Promise<BankRule[]> {
  return store().reorderBankRules(userId, companyId, orderedRuleIds);
}

export function applyBankRuleBatch(
  userId: string,
  companyId: string,
  input: ApplyBankRuleBatchInput,
): Promise<{ recordedCount: number }> {
  return store().applyBankRuleBatch(userId, companyId, input);
}
