"use client";

import { deserializeMoney } from "@ambial/core/money";
import { Check } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useMemo, useRef, useState } from "react";
import { applyBankRuleBatchAction } from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import { Badge, Button, Dialog, Feedback } from "@/components/ui";
import { useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import {
  type BankRuleBatchItemInput,
  type BankRuleMatch,
  isVatApplicableForDate,
} from "@/lib/bank-rules";
import { isActionAllowed } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
import { suggestExpenseHintsFromReceipts } from "@/lib/receipt-matching";
import type { Receipt } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { getCountryVatRate, getCountryVatRates } from "@/lib/vat";

export type BankRuleBatchRow = {
  transaction: ImportedStatementRow;
  match: BankRuleMatch;
};

export function BankRuleBatchDialog({
  companyId,
  matches,
  receipts,
  onClose,
  onApplied,
}: {
  companyId: string;
  matches: readonly BankRuleBatchRow[];
  receipts: readonly Receipt[];
  onClose: () => void;
  onApplied: (count: number) => void;
}) {
  const consentId = useId();
  const router = useRouter();
  const { company, capabilities } = useShell();
  const vatRates = useMemo(
    () =>
      isActionAllowed(capabilities.vat.record)
        ? getCountryVatRates(company.businessProfile?.countryCode)
        : [],
    [capabilities.vat.record, company.businessProfile?.countryCode],
  );

  const [uncheckedIds, setUncheckedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const approvalIdsRef = useRef<Map<string, string>>(new Map());

  const resolvedRows = useMemo(
    () =>
      matches.map(({ transaction, match }) => {
        const linked = receipts.filter((r) => r.transactionId === transaction.id);
        const applicableVatRates = isVatApplicableForDate(
          company.vatSettings,
          transaction.completedDate,
        )
          ? vatRates
          : [];
        const receiptHints = suggestExpenseHintsFromReceipts(
          transaction,
          linked,
          applicableVatRates,
        );
        const vatRateId = receiptHints.vatRateId ?? match.effectiveVatRateId ?? undefined;
        const vatFromReceipt = Boolean(receiptHints.vatRateId);
        const vatRate = vatRateId
          ? getCountryVatRate(company.businessProfile?.countryCode, vatRateId)
          : null;
        const expenseDescription =
          match.rule.expenseDescription ?? receiptHints.description ?? undefined;
        return {
          transaction,
          match,
          vatRateId,
          vatFromReceipt,
          vatRate,
          expenseDescription,
        };
      }),
    [matches, receipts, vatRates, company.vatSettings, company.businessProfile?.countryCode],
  );

  const selectedRows = resolvedRows.filter((row) => !uncheckedIds.has(row.transaction.id));

  function toggleRow(txId: string) {
    setConfirmed(false);
    setStale(false);
    setError("");
    setUncheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(txId)) next.delete(txId);
      else next.add(txId);
      return next;
    });
  }

  async function applySelected() {
    if (pending || !confirmed || !selectedRows.length) return;
    setPending(true);
    setError("");
    setStale(false);
    const items: BankRuleBatchItemInput[] = selectedRows.map((row) => ({
      transactionId: row.transaction.id,
      evidenceHash: row.transaction.evidenceHash,
      ruleId: row.match.rule.id,
      category: row.match.rule.categoryId,
      categoryName: row.match.rule.categoryName,
      ...(row.vatRateId ? { vatRateId: row.vatRateId } : {}),
      ...(row.expenseDescription ? { expenseDescription: row.expenseDescription } : {}),
    }));
    const payloadKey = JSON.stringify(items);
    let approvalId = approvalIdsRef.current.get(payloadKey);
    if (!approvalId) {
      approvalId = crypto.randomUUID();
      approvalIdsRef.current.set(payloadKey, approvalId);
    }
    try {
      const result = await applyBankRuleBatchAction(companyId, { approvalId, items });
      if ("error" in result) {
        setError(result.error);
        setStale(Boolean(result.stale));
      } else {
        onApplied(result.recordedCount);
      }
    } catch {
      setError(t("transactions.bulkApprovalUncertain"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={company.name}
      title={t("transactions.bankRuleBatchDialogTitle")}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <div className="grid gap-4 p-6">
        <p className="text-body text-muted-foreground">
          {t("transactions.bankRuleBatchDialogIntro")}
        </p>

        <div className="grid max-h-[24rem] gap-2.5 overflow-y-auto pr-1">
          {resolvedRows.map(
            ({ transaction, match, vatRate, vatFromReceipt, expenseDescription }) => {
              const checked = !uncheckedIds.has(transaction.id);
              return (
                <label
                  key={transaction.id}
                  className="grid cursor-pointer gap-2.5 rounded-lg border border-border p-3.5 transition-colors hover:bg-subtle/40"
                >
                  <div className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={pending}
                      onChange={() => toggleRow(transaction.id)}
                      className="mt-1 size-4 shrink-0 accent-foreground"
                    />
                    <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2 sm:gap-4">
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">
                          {transaction.description}
                        </div>
                        <div className="text-caption text-muted-foreground">
                          {formatDate(transaction.completedDate)} · {transaction.account}
                        </div>
                        <div className="mt-1 text-body font-medium text-foreground">
                          <MoneyAmount value={deserializeMoney(transaction.amount)} />
                        </div>
                      </div>
                      <div className="min-w-0 sm:border-l sm:border-border/70 sm:pl-4">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="accent">{match.rule.name}</Badge>
                        </div>
                        <div className="mt-1 font-medium text-foreground">
                          {match.rule.categoryName}
                        </div>
                        {vatRate ? (
                          <div className="text-caption text-muted-foreground">
                            {vatRate.name}
                            {vatFromReceipt ? ` · ${t("transactions.bankRuleReceiptVatNote")}` : ""}
                          </div>
                        ) : match.vatSkippedForDate ? (
                          <div className="text-caption text-muted-foreground">
                            {company.vatSettings?.registered
                              ? t("transactions.bankRuleVatSkippedNote")
                              : t("transactions.bankRuleVatSkippedNotRegistered")}
                          </div>
                        ) : null}
                        {expenseDescription ? (
                          <div className="truncate text-caption text-muted-foreground">
                            {expenseDescription}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </label>
              );
            },
          )}
        </div>

        <label htmlFor={consentId} className="flex cursor-pointer items-start gap-2.5 text-body">
          <input
            id={consentId}
            type="checkbox"
            checked={confirmed}
            disabled={pending || selectedRows.length === 0}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
            className="mt-1 size-4 accent-foreground"
          />
          <span>
            {t("transactions.bankRuleBatchConsent", {
              count: selectedRows.length,
              companyName: company.name,
            })}
          </span>
        </label>

        {error ? (
          <Feedback tone="danger" title={error}>
            {stale ? (
              <Button
                size="sm"
                className="mt-2"
                onClick={() => {
                  router.refresh();
                  onClose();
                }}
              >
                {t("transactions.reloadTransactions")}
              </Button>
            ) : null}
          </Feedback>
        ) : null}

        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose} disabled={pending}>
            {t("company.cancel")}
          </Button>
          <Button
            variant="primary"
            leadingIcon={<Check />}
            loading={pending}
            disabled={!confirmed || selectedRows.length === 0}
            onClick={() => void applySelected()}
          >
            {t("transactions.bankRuleBatchApproveAction", { count: selectedRows.length })}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
