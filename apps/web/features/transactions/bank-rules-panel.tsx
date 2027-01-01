"use client";

import { deserializeMoney } from "@ambial/core/money";
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2, Zap } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  deleteBankRuleAction,
  reorderBankRulesAction,
  updateBankRuleAction,
} from "@/app/app/companies/[companyId]/transactions/actions";
import { formatMoney } from "@/components/money/format-money";
import { Badge, Button, Card, Dialog, EmptyState, Feedback, IconButton } from "@/components/ui";
import { useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { type BankRule, sortBankRules } from "@/lib/bank-rules";
import { hasCompanyPermission, isActionAllowed } from "@/lib/company-capabilities";
import { getCountryVatRate } from "@/lib/vat";

function describeConditions(rule: BankRule): string {
  const fieldLabel =
    rule.matchField === "description"
      ? t("transactions.bankRuleMatchFieldDescription")
      : rule.matchField === "reference"
        ? t("transactions.bankRuleMatchFieldReference")
        : t("transactions.bankRuleMatchFieldBoth");
  const opLabel =
    rule.matchOperator === "starts_with"
      ? t("transactions.bankRuleOperatorStartsWith").toLowerCase()
      : rule.matchOperator === "exact"
        ? "equals"
        : t("transactions.bankRuleOperatorContains").toLowerCase();

  const parts = [`${fieldLabel} ${opLabel} “${rule.matchValue}”`];
  if (rule.accountFilter) parts.push(`Account: ${rule.accountFilter}`);
  if (rule.currencyFilter && !rule.minAmountMinor && !rule.maxAmountMinor) {
    parts.push(`Currency: ${rule.currencyFilter}`);
  }
  if (rule.currencyFilter && (rule.minAmountMinor || rule.maxAmountMinor)) {
    const min = rule.minAmountMinor
      ? formatMoney(
          deserializeMoney({ currency: rule.currencyFilter, minorUnits: rule.minAmountMinor }),
        )
      : null;
    const max = rule.maxAmountMinor
      ? formatMoney(
          deserializeMoney({ currency: rule.currencyFilter, minorUnits: rule.maxAmountMinor }),
        )
      : null;
    if (min && max) parts.push(`Amount: ${min} to ${max}`);
    else if (min) parts.push(`Amount: at least ${min}`);
    else if (max) parts.push(`Amount: up to ${max}`);
  }
  return parts.join(" · ");
}

export function BankRulesPanel({
  companyId,
  rules,
  unreviewedCountByRuleId,
  onCreateRule,
  onEditRule,
  onChanged,
}: {
  companyId: string;
  rules: BankRule[];
  unreviewedCountByRuleId: ReadonlyMap<string, number>;
  onCreateRule: () => void;
  onEditRule: (rule: BankRule) => void;
  onChanged: (message: string) => void;
}) {
  const { company, capabilities } = useShell();
  const canWriteBooks = hasCompanyPermission(capabilities.role, "bookkeeping.write");
  const canRecordVat = isActionAllowed(capabilities.vat.record);
  const router = useRouter();
  const [isRefreshing, startRefresh] = useTransition();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BankRule | null>(null);
  const [error, setError] = useState("");
  const ordered = sortBankRules(rules);

  function notifyAndRefresh(message: string) {
    onChanged(message);
    startRefresh(() => {
      router.refresh();
    });
  }

  async function toggleEnabled(rule: BankRule) {
    if (busyId || reordering || isRefreshing) return;
    setError("");
    setBusyId(rule.id);
    const effectiveVatRateId =
      canRecordVat &&
      rule.vatRateId &&
      getCountryVatRate(company.businessProfile?.countryCode, rule.vatRateId)
        ? rule.vatRateId
        : null;
    try {
      const response = await updateBankRuleAction(companyId, rule.id, {
        name: rule.name,
        enabled: !rule.enabled,
        autoApprove: rule.autoApprove,
        matchField: rule.matchField,
        matchOperator: rule.matchOperator,
        matchValue: rule.matchValue,
        accountFilter: rule.accountFilter,
        currencyFilter: rule.currencyFilter,
        minAmountMinor: rule.minAmountMinor,
        maxAmountMinor: rule.maxAmountMinor,
        categoryId: rule.categoryId,
        vatRateId: effectiveVatRateId,
        expenseDescription: rule.expenseDescription,
      });
      if ("error" in response) setError(response.error);
      else notifyAndRefresh(t("transactions.bankRuleUpdated"));
    } catch {
      setError(t("transactions.bankRuleSaveFailed"));
    } finally {
      setBusyId(null);
    }
  }

  async function moveRule(index: number, direction: -1 | 1) {
    const destination = index + direction;
    if (destination < 0 || destination >= ordered.length || reordering || busyId || isRefreshing)
      return;
    setError("");
    setReordering(true);
    const next = [...ordered];
    const [moved] = next.splice(index, 1);
    if (!moved) {
      setReordering(false);
      return;
    }
    next.splice(destination, 0, moved);
    try {
      const response = await reorderBankRulesAction(
        companyId,
        next.map((item) => item.id),
      );
      if ("error" in response) setError(response.error);
      else notifyAndRefresh(t("transactions.bankRuleUpdated"));
    } catch {
      setError(t("transactions.bankRuleReorderFailed"));
    } finally {
      setReordering(false);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || busyId || isRefreshing) return;
    setError("");
    setBusyId(deleteTarget.id);
    try {
      const response = await deleteBankRuleAction(companyId, deleteTarget.id);
      if ("error" in response) setError(response.error);
      else {
        setDeleteTarget(null);
        notifyAndRefresh(t("transactions.bankRuleDeleted"));
      }
    } catch {
      setError(t("transactions.bankRuleDeleteFailed"));
    } finally {
      setBusyId(null);
    }
  }

  if (ordered.length === 0) {
    return (
      <EmptyState
        icon={<Zap />}
        title={t("transactions.bankRulesEmptyTitle")}
        description={t("transactions.bankRulesEmptyDescription")}
        action={
          canWriteBooks ? (
            <Button variant="primary" leadingIcon={<Plus />} onClick={onCreateRule}>
              {t("transactions.createBankRule")}
            </Button>
          ) : undefined
        }
      />
    );
  }

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-body text-muted-foreground">{t("transactions.bankRulesIntro")}</p>
        {canWriteBooks ? (
          <Button size="sm" variant="primary" leadingIcon={<Plus />} onClick={onCreateRule}>
            {t("transactions.newBankRule")}
          </Button>
        ) : null}
      </div>
      {error ? <Feedback tone="danger" title={error} /> : null}
      <Card as="div" className="divide-y divide-border">
        {ordered.map((rule, index) => {
          const vatRate =
            canRecordVat && rule.vatRateId
              ? getCountryVatRate(company.businessProfile?.countryCode, rule.vatRateId)
              : null;
          const unreviewedCount = unreviewedCountByRuleId.get(rule.id) ?? 0;
          const rowBusy = busyId === rule.id || reordering || isRefreshing;
          return (
            <div
              key={rule.id}
              className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start sm:justify-between sm:gap-4 sm:px-5"
            >
              <div className="flex min-w-0 flex-1 items-start gap-3">
                {canWriteBooks ? (
                  <div className="flex shrink-0 flex-col gap-0.5 pt-0.5">
                    <IconButton
                      size="xs"
                      label={t("transactions.bankRuleMoveUp", { name: rule.name })}
                      disabled={index === 0 || rowBusy}
                      onClick={() => void moveRule(index, -1)}
                    >
                      <ArrowUp aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      size="xs"
                      label={t("transactions.bankRuleMoveDown", { name: rule.name })}
                      disabled={index === ordered.length - 1 || rowBusy}
                      onClick={() => void moveRule(index, 1)}
                    >
                      <ArrowDown aria-hidden="true" />
                    </IconButton>
                  </div>
                ) : null}
                <div className="grid min-w-0 flex-1 gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{rule.name}</span>
                    {rule.autoApprove && rule.enabled && !rule.categoryArchived ? (
                      <Badge tone="accent">{t("transactions.bankRuleBadgeAutoApprove")}</Badge>
                    ) : null}
                    {!rule.enabled ? (
                      <Badge tone="neutral">{t("transactions.bankRuleBadgePaused")}</Badge>
                    ) : null}
                    {rule.categoryArchived ? (
                      <Badge tone="danger">{t("transactions.bankRuleBadgeCategoryArchived")}</Badge>
                    ) : null}
                    {unreviewedCount > 0 ? (
                      <Badge tone="accent">
                        {t("transactions.bankRuleUnreviewedMatches", { count: unreviewedCount })}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="text-caption text-muted-foreground">{describeConditions(rule)}</p>
                  <p className="text-caption text-foreground">
                    {rule.categoryName}
                    {vatRate ? ` · ${vatRate.name}` : ""}
                    {rule.expenseDescription ? ` · “${rule.expenseDescription}”` : ""}
                  </p>
                </div>
              </div>
              {canWriteBooks ? (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-9 sm:pl-0">
                  {!rule.categoryArchived ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={rowBusy}
                      onClick={() => void toggleEnabled(rule)}
                    >
                      {rule.enabled
                        ? t("transactions.bankRulePause")
                        : t("transactions.bankRuleEnable")}
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="ghost"
                    leadingIcon={<Pencil />}
                    disabled={rowBusy}
                    onClick={() => onEditRule(rule)}
                  >
                    {t("company.edit")}
                  </Button>
                  <IconButton
                    size="xs"
                    label={`${t("transactions.deleteBankRule")} ${rule.name}`}
                    disabled={rowBusy}
                    onClick={() => setDeleteTarget(rule)}
                  >
                    <Trash2 aria-hidden="true" />
                  </IconButton>
                </div>
              ) : null}
            </div>
          );
        })}
      </Card>
      {canWriteBooks && deleteTarget ? (
        <Dialog
          eyebrow={company.name}
          title={t("transactions.deleteBankRule")}
          onClose={() => {
            if (!busyId) setDeleteTarget(null);
          }}
        >
          <div className="grid gap-4 p-6">
            <p className="text-body text-foreground">
              {t("transactions.deleteBankRuleConfirm", { name: deleteTarget.name })}
            </p>
            <div className="flex justify-end gap-2">
              <Button disabled={Boolean(busyId)} onClick={() => setDeleteTarget(null)}>
                {t("company.cancel")}
              </Button>
              <Button
                variant="danger"
                loading={busyId === deleteTarget.id}
                onClick={() => void confirmDelete()}
              >
                {t("transactions.deleteBankRule")}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
