"use client";

import type { Money } from "@ambial/core/money";
import type { TaxRate } from "@ambial/core/tax";
import { Check } from "lucide-react";
import { useId, useState } from "react";

import {
  approveExpenseAction,
  createBankRuleAction,
} from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Button, Dialog, Feedback, SummaryList, TextField } from "@/components/ui";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { MAX_BANK_RULE_MATCH_VALUE_LENGTH, suggestRuleMatchValue } from "@/lib/bank-rules";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { computeExpenseVat } from "@/lib/vat";

export function ImportedExpenseDialog({
  companyId,
  companyName,
  row,
  amount,
  expenseDescription,
  category,
  vatRate,
  canSaveAsRule = false,
  onClose,
  onApproved,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  amount: Money;
  expenseDescription: string;
  category: ExpenseCategoryChoice;
  vatRate?: TaxRate;
  canSaveAsRule?: boolean;
  onClose: () => void;
  onApproved: (outcome?: { ruleSaved?: boolean; ruleError?: string }) => void;
}) {
  const id = useId();
  const suggestedMatch = suggestRuleMatchValue(row.description) || row.description.trim();
  const [approvalId] = useState(() => crypto.randomUUID());
  const [confirmed, setConfirmed] = useState(false);
  const [saveAsRule, setSaveAsRule] = useState(false);
  const [ruleMatchValue, setRuleMatchValue] = useState(suggestedMatch);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const vatBreakdown = vatRate ? computeExpenseVat(amount, vatRate) : null;
  const showRuleOption = canSaveAsRule && Boolean(suggestedMatch);

  async function approve() {
    if (pending || !confirmed) return;
    const trimmedMatch = ruleMatchValue.trim();
    if (showRuleOption && saveAsRule && !trimmedMatch) {
      setError(t("transactions.bankRuleSaveFailed"));
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await approveExpenseAction(companyId, {
        approvalId,
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        category: category.id,
        categoryName: category.name,
        expenseDescription,
        ...(vatRate ? { vatRateId: vatRate.id } : {}),
      });
      if ("error" in result) {
        setError(result.error);
        return;
      }
      if (showRuleOption && saveAsRule && trimmedMatch) {
        try {
          const ruleResult = await createBankRuleAction(companyId, {
            name: trimmedMatch,
            enabled: true,
            autoApprove: false,
            matchField: "description_or_reference",
            matchOperator: "contains",
            matchValue: trimmedMatch,
            accountFilter: null,
            currencyFilter: null,
            minAmountMinor: null,
            maxAmountMinor: null,
            categoryId: category.id,
            vatRateId: vatRate?.id ?? null,
            expenseDescription: expenseDescription || null,
          });
          if ("error" in ruleResult) {
            onApproved({ ruleError: ruleResult.error });
            return;
          }
          onApproved({ ruleSaved: true });
          return;
        } catch {
          onApproved({ ruleError: t("transactions.bankRuleSaveFailed") });
          return;
        }
      }
      onApproved();
    } catch {
      setError(t("transactions.expenseApprovalUncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={companyName}
      title={t("transactions.approveExpenseTitle", { companyName })}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-5 p-6">
        <p>
          {vatRate
            ? rich("transactions.approveExpenseVatEffect", {
                amount: <MoneyAmount value={amount} />,
                category: category.name,
                companyName,
                vatRate: vatRate.name,
              })
            : rich("transactions.approveExpenseEffect", {
                amount: <MoneyAmount value={amount} />,
                category: category.name,
                companyName,
              })}
        </p>
        <SummaryList
          items={[
            { label: t("transactions.company"), value: companyName },
            { label: t("transactions.date"), value: formatDate(row.completedDate) },
            { label: t("transactions.bankDescription"), value: row.description },
            ...(expenseDescription
              ? [{ label: t("transactions.expenseDescription"), value: expenseDescription }]
              : []),
            { label: t("transactions.wallet"), value: `${row.account} · ${row.amount.currency}` },
            { label: t("transactions.expenseAmount"), value: <MoneyAmount value={amount} /> },
            { label: t("transactions.category"), value: category.name },
            ...(vatRate && vatBreakdown
              ? [
                  { label: t("transactions.vatRate"), value: vatRate.name },
                  {
                    label: t("transactions.vatNetAmount"),
                    value: (
                      <MoneyAmount
                        value={{
                          currency: amount.currency,
                          minorUnits: BigInt(vatBreakdown.netMinorUnits),
                        }}
                      />
                    ),
                  },
                  {
                    label:
                      vatRate.treatment === "reverse-charge"
                        ? t("transactions.vatReverseCharge")
                        : t("transactions.vatAmount"),
                    value: (
                      <MoneyAmount
                        value={{
                          currency: amount.currency,
                          minorUnits: BigInt(
                            vatRate.treatment === "reverse-charge"
                              ? vatBreakdown.reverseChargeVatMinorUnits
                              : vatBreakdown.vatMinorUnits,
                          ),
                        }}
                      />
                    ),
                  },
                ]
              : []),
          ]}
        />
        {showRuleOption ? (
          <div className="grid gap-2.5 rounded-md border border-border bg-subtle/50 p-3">
            <label
              htmlFor={`${id}-save-rule`}
              className="flex cursor-pointer items-start gap-2 text-body"
            >
              <input
                id={`${id}-save-rule`}
                type="checkbox"
                checked={saveAsRule}
                disabled={pending}
                onChange={(event) => setSaveAsRule(event.currentTarget.checked)}
                className="mt-1 accent-foreground"
              />
              <span>
                {t("transactions.bankRuleSaveFromExpenseToggle", {
                  match: ruleMatchValue.trim() || suggestedMatch,
                })}
              </span>
            </label>
            {saveAsRule ? (
              <TextField
                id={`${id}-rule-match`}
                label={t("transactions.bankRuleSaveFromExpenseMatchLabel")}
                maxLength={MAX_BANK_RULE_MATCH_VALUE_LENGTH}
                disabled={pending}
                value={ruleMatchValue}
                onChange={(event) => setRuleMatchValue(event.currentTarget.value)}
              />
            ) : null}
          </div>
        ) : null}
        <label htmlFor={id} className="flex items-start gap-2 text-body">
          <input
            id={id}
            type="checkbox"
            checked={confirmed}
            disabled={pending}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
            className="mt-1 accent-foreground"
          />
          {t("transactions.approveExpenseConsent", { companyName })}
        </label>
        {error ? (
          <Feedback tone="danger" title={t("transactions.expenseNotConfirmed")}>
            <p>{error}</p>
          </Feedback>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose} disabled={pending}>
            {t("transactions.keepReviewing")}
          </Button>
          <Button
            variant="primary"
            leadingIcon={<Check />}
            loading={pending}
            disabled={!confirmed || (showRuleOption && saveAsRule && !ruleMatchValue.trim())}
            onClick={approve}
          >
            {t("transactions.approveExpense")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
