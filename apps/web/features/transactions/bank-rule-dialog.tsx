"use client";

import {
  createMoney,
  type Currency,
  currencyDecimals,
  deserializeMoney,
  moneyDecimal,
} from "@ambial/core/money";
import { useEffect, useId, useMemo, useState } from "react";
import {
  createBankRuleAction,
  updateBankRuleAction,
} from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  Dialog,
  Disclosure,
  Feedback,
  NativeSelect,
  TextField,
} from "@/components/ui";
import { useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import {
  type BankRule,
  type BankRuleInput,
  type BankRuleMatchField,
  type BankRuleMatchOperator,
  MAX_BANK_RULE_MATCH_VALUE_LENGTH,
  MAX_BANK_RULE_NAME_LENGTH,
  parseRuleAmountBound,
  previewBankRuleDraft,
} from "@/lib/bank-rules";
import { isActionAllowed } from "@/lib/company-capabilities";
import { nativeCurrencies } from "@/lib/currencies";
import { type ExpenseCategoryChoice, MAX_EXPENSE_DESCRIPTION_LENGTH } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import { isDateLocked } from "@/lib/period-locks";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { getCountryVatRates } from "@/lib/vat";

export type BankRuleDialogSeed = {
  name?: string;
  matchValue?: string;
  categoryId?: string;
  vatRateId?: string | null;
  expenseDescription?: string | null;
  accountFilter?: string | null;
  currencyFilter?: Currency | null;
};

function minorToDecimalInput(minor: string | null, currency: Currency | null): string {
  if (!minor || !currency) return "";
  return moneyDecimal(deserializeMoney({ currency, minorUnits: minor }));
}

export function BankRuleDialog({
  companyId,
  rule,
  seed,
  categories,
  transactions,
  onClose,
  onSaved,
}: {
  companyId: string;
  rule?: BankRule | null;
  seed?: BankRuleDialogSeed | null;
  categories: ExpenseCategoryChoice[];
  transactions: ImportedStatementRow[];
  onClose: () => void;
  onSaved: (saved: BankRule, mode: "create" | "update") => void;
}) {
  const id = useId();
  const { company, capabilities } = useShell();
  const vatRates = isActionAllowed(capabilities.vat.record)
    ? getCountryVatRates(company.businessProfile?.countryCode)
    : [];

  const [name, setName] = useState(rule?.name ?? seed?.name ?? "");
  const [matchField, setMatchField] = useState<BankRuleMatchField>(
    rule?.matchField ?? "description_or_reference",
  );
  const [matchOperator, setMatchOperator] = useState<BankRuleMatchOperator>(
    rule?.matchOperator ?? "contains",
  );
  const [matchValue, setMatchValue] = useState(rule?.matchValue ?? seed?.matchValue ?? "");
  const [accountFilter, setAccountFilter] = useState(
    rule?.accountFilter ?? seed?.accountFilter ?? "",
  );
  const [currencyFilter, setCurrencyFilter] = useState<string>(
    rule?.currencyFilter ?? seed?.currencyFilter ?? "",
  );
  const [minAmount, setMinAmount] = useState(
    minorToDecimalInput(rule?.minAmountMinor ?? null, rule?.currencyFilter ?? null),
  );
  const [maxAmount, setMaxAmount] = useState(
    minorToDecimalInput(rule?.maxAmountMinor ?? null, rule?.currencyFilter ?? null),
  );
  const validSeedCategoryId =
    seed?.categoryId && categories.some((cat) => cat.id === seed.categoryId) ? seed.categoryId : "";
  const [categoryId, setCategoryId] = useState(
    rule
      ? rule.categoryArchived
        ? ""
        : rule.categoryId
      : validSeedCategoryId || (categories[0]?.id ?? ""),
  );
  const initialVatCandidate = rule?.vatRateId ?? seed?.vatRateId ?? "";
  const hasValidInitialVat = vatRates.some((rate) => rate.id === initialVatCandidate);
  const [vatRateId, setVatRateId] = useState(hasValidInitialVat ? initialVatCandidate : "");
  const effectiveVatRateId = vatRates.some((rate) => rate.id === vatRateId) ? vatRateId : "";
  useEffect(() => {
    if (vatRateId && !vatRates.some((rate) => rate.id === vatRateId)) {
      setVatRateId("");
    }
  }, [vatRateId, vatRates]);
  const previousVatCleared = Boolean(
    rule?.vatRateId && !vatRates.some((rate) => rate.id === rule.vatRateId),
  );
  const [expenseDescription, setExpenseDescription] = useState(
    rule?.expenseDescription ?? seed?.expenseDescription ?? "",
  );
  const [autoApprove, setAutoApprove] = useState(rule?.autoApprove ?? false);
  const [moreOpen, setMoreOpen] = useState(
    Boolean(
      rule &&
        (rule.name !== rule.matchValue ||
          rule.matchField !== "description_or_reference" ||
          rule.accountFilter ||
          rule.currencyFilter ||
          rule.minAmountMinor ||
          rule.maxAmountMinor),
    ),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const accountNames = useMemo(
    () =>
      [...new Set(transactions.map((tx) => tx.account).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [transactions],
  );
  const currencyOptions = useMemo(() => {
    const codes = new Set<string>(nativeCurrencies);
    for (const tx of transactions) {
      if (tx.amount.currency) codes.add(tx.amount.currency);
    }
    if (rule?.currencyFilter) codes.add(rule.currencyFilter);
    if (seed?.currencyFilter) codes.add(seed.currencyFilter);
    return [...codes].sort((a, b) => a.localeCompare(b));
  }, [transactions, rule?.currencyFilter, seed?.currencyFilter]);

  const parsedCurrency = (currencyFilter || null) as Currency | null;
  const minParsed = parsedCurrency ? parseRuleAmountBound(minAmount, parsedCurrency) : null;
  const maxParsed = parsedCurrency ? parseRuleAmountBound(maxAmount, parsedCurrency) : null;

  const preview = useMemo(() => {
    if (minParsed === "invalid" || maxParsed === "invalid") {
      return { unreviewedMatches: [], pastMatches: [] };
    }
    return previewBankRuleDraft(
      {
        matchField,
        matchOperator,
        matchValue,
        accountFilter: accountFilter.trim() || null,
        currencyFilter: parsedCurrency,
        minAmountMinor: minParsed,
        maxAmountMinor: maxParsed,
      },
      transactions,
      company.lockDate,
    );
  }, [
    matchField,
    matchOperator,
    matchValue,
    accountFilter,
    parsedCurrency,
    minParsed,
    maxParsed,
    transactions,
    company.lockDate,
  ]);

  const previewSamples = [...preview.unreviewedMatches, ...preview.pastMatches].slice(0, 4);
  const totalMatches = preview.unreviewedMatches.length + preview.pastMatches.length;

  async function submit() {
    if (pending) return;
    setError("");
    if (!matchValue.trim()) {
      setError("Enter match text for this rule.");
      return;
    }
    if (!categoryId) {
      setError("Choose an expense category.");
      return;
    }
    if ((minAmount.trim() || maxAmount.trim()) && !parsedCurrency) {
      setError(t("transactions.bankRuleAmountCurrencyHint"));
      return;
    }
    if (minParsed === "invalid") {
      setError("Minimum amount must be a valid non-negative amount for the selected currency.");
      return;
    }
    if (maxParsed === "invalid") {
      setError("Maximum amount must be a valid non-negative amount for the selected currency.");
      return;
    }
    if (minParsed !== null && maxParsed !== null && BigInt(minParsed) > BigInt(maxParsed)) {
      setError("Minimum amount cannot be greater than maximum amount.");
      return;
    }

    const payload: BankRuleInput = {
      name: name.trim() || matchValue.trim(),
      enabled: rule ? rule.enabled : true,
      autoApprove,
      matchField,
      matchOperator,
      matchValue: matchValue.trim(),
      accountFilter: accountFilter.trim() || null,
      currencyFilter: parsedCurrency,
      minAmountMinor: minParsed,
      maxAmountMinor: maxParsed,
      categoryId,
      vatRateId: effectiveVatRateId || null,
      expenseDescription: expenseDescription.trim() || null,
    };

    setPending(true);
    try {
      const response = rule
        ? await updateBankRuleAction(companyId, rule.id, payload)
        : await createBankRuleAction(companyId, payload);
      if ("error" in response) {
        setError(response.error);
      } else {
        onSaved(response.data, rule ? "update" : "create");
      }
    } catch {
      setError(t("transactions.bankRuleSaveFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      eyebrow={company.name}
      title={rule ? t("transactions.editBankRule") : t("transactions.createBankRule")}
      onClose={() => {
        if (!pending) onClose();
      }}
    >
      <form
        className="grid gap-4 p-6"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_148px]">
          <TextField
            id={`${id}-match-value`}
            label={t("transactions.bankRuleMatchValueLabel")}
            placeholder={t("transactions.bankRuleMatchValuePlaceholder")}
            maxLength={MAX_BANK_RULE_MATCH_VALUE_LENGTH}
            required
            value={matchValue}
            onChange={(event) => setMatchValue(event.currentTarget.value)}
          />
          <div className="grid gap-1.5">
            <label htmlFor={`${id}-operator`} className="text-body font-medium text-foreground">
              {t("transactions.bankRuleMatchOperatorLabel")}
            </label>
            <NativeSelect
              id={`${id}-operator`}
              value={matchOperator}
              onChange={(event) =>
                setMatchOperator(event.currentTarget.value as BankRuleMatchOperator)
              }
            >
              <option value="contains">{t("transactions.bankRuleOperatorContains")}</option>
              <option value="starts_with">{t("transactions.bankRuleOperatorStartsWith")}</option>
              <option value="exact">{t("transactions.bankRuleOperatorExact")}</option>
            </NativeSelect>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <label htmlFor={`${id}-category`} className="text-body font-medium text-foreground">
              {t("transactions.expenseCategory")}
            </label>
            <NativeSelect
              id={`${id}-category`}
              value={categoryId}
              onChange={(event) => setCategoryId(event.currentTarget.value)}
              required
            >
              <option value="">{t("transactions.chooseACategory")}</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </NativeSelect>
          </div>

          {vatRates.length > 0 ? (
            <div className="grid gap-1.5">
              <label htmlFor={`${id}-vat`} className="text-body font-medium text-foreground">
                {t("transactions.vatRate")}
              </label>
              <NativeSelect
                id={`${id}-vat`}
                value={vatRateId}
                onChange={(event) => setVatRateId(event.currentTarget.value)}
              >
                <option value="">{t("transactions.chooseVatRate")}</option>
                {vatRates.map((rate) => (
                  <option key={rate.id} value={rate.id}>
                    {rate.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : null}
        </div>
        {rule?.categoryArchived ? (
          <p className="text-caption text-muted-foreground">
            {t("transactions.bankRuleArchivedCategoryNote", { name: rule.categoryName })}
          </p>
        ) : null}
        {previousVatCleared ? (
          <p className="text-caption text-muted-foreground">
            {t("transactions.bankRuleVatClearedNote")}
          </p>
        ) : null}

        <TextField
          id={`${id}-description`}
          label={t("transactions.descriptionOptional")}
          placeholder={t("transactions.whatWasThisExpenseFor")}
          maxLength={MAX_EXPENSE_DESCRIPTION_LENGTH}
          value={expenseDescription}
          onChange={(event) => setExpenseDescription(event.currentTarget.value)}
        />

        <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-subtle/50 p-3 text-body">
          <input
            type="checkbox"
            checked={autoApprove}
            disabled={pending}
            onChange={(event) => setAutoApprove(event.currentTarget.checked)}
            className="mt-1 size-4 accent-foreground"
          />
          <span className="grid gap-0.5">
            <span className="font-medium text-foreground">
              {t("transactions.bankRuleAutoApproveLabel")}
            </span>
            <span className="text-caption text-muted-foreground">
              {t("transactions.bankRuleAutoApproveHint")}
            </span>
          </span>
        </label>

        <Disclosure
          title={t("transactions.bankRuleMoreOptions")}
          open={moreOpen}
          onOpenChange={setMoreOpen}
        >
          <div className="grid gap-3 pt-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField
                id={`${id}-name`}
                label={t("transactions.bankRuleNameLabel")}
                placeholder={t("transactions.bankRuleNamePlaceholder")}
                maxLength={MAX_BANK_RULE_NAME_LENGTH}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
              />
              <div className="grid gap-1.5">
                <label htmlFor={`${id}-field`} className="text-body font-medium text-foreground">
                  {t("transactions.bankRuleMatchFieldLabel")}
                </label>
                <NativeSelect
                  id={`${id}-field`}
                  value={matchField}
                  onChange={(event) =>
                    setMatchField(event.currentTarget.value as BankRuleMatchField)
                  }
                >
                  <option value="description_or_reference">
                    {t("transactions.bankRuleMatchFieldBoth")}
                  </option>
                  <option value="description">
                    {t("transactions.bankRuleMatchFieldDescription")}
                  </option>
                  <option value="reference">{t("transactions.bankRuleMatchFieldReference")}</option>
                </NativeSelect>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <label htmlFor={`${id}-account`} className="text-body font-medium text-foreground">
                  {t("transactions.bankRuleAccountLabel")}
                </label>
                <NativeSelect
                  id={`${id}-account`}
                  value={accountFilter}
                  onChange={(event) => setAccountFilter(event.currentTarget.value)}
                >
                  <option value="">{t("transactions.bankRuleAnyAccount")}</option>
                  {accountNames.map((acct) => (
                    <option key={acct} value={acct}>
                      {acct}
                    </option>
                  ))}
                  {accountFilter && !accountNames.includes(accountFilter) ? (
                    <option value={accountFilter}>{accountFilter}</option>
                  ) : null}
                </NativeSelect>
              </div>

              <div className="grid gap-1.5">
                <label htmlFor={`${id}-currency`} className="text-body font-medium text-foreground">
                  {t("transactions.bankRuleCurrencyLabel")}
                </label>
                <NativeSelect
                  id={`${id}-currency`}
                  value={currencyFilter}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setCurrencyFilter(next);
                    if (!next) {
                      setMinAmount("");
                      setMaxAmount("");
                    }
                  }}
                >
                  <option value="">{t("transactions.bankRuleAnyCurrency")}</option>
                  {currencyOptions.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <TextField
                id={`${id}-min`}
                label={t("transactions.bankRuleMinAmountLabel")}
                inputMode="decimal"
                placeholder={
                  parsedCurrency ? moneyDecimal(createMoney(0n, parsedCurrency)) : "0.00"
                }
                disabled={!parsedCurrency}
                value={minAmount}
                onChange={(event) => setMinAmount(event.currentTarget.value)}
              />
              <TextField
                id={`${id}-max`}
                label={t("transactions.bankRuleMaxAmountLabel")}
                inputMode="decimal"
                placeholder={
                  parsedCurrency
                    ? moneyDecimal(
                        createMoney(
                          500n * 10n ** BigInt(currencyDecimals(parsedCurrency)),
                          parsedCurrency,
                        ),
                      )
                    : "500.00"
                }
                disabled={!parsedCurrency}
                value={maxAmount}
                onChange={(event) => setMaxAmount(event.currentTarget.value)}
              />
            </div>
            {!parsedCurrency ? (
              <p className="text-caption text-muted-foreground">
                {t("transactions.bankRuleAmountCurrencyHint")}
              </p>
            ) : null}
          </div>
        </Disclosure>

        <section
          aria-label={t("transactions.bankRuleLivePreviewTitle")}
          className="grid gap-2 rounded-md border border-border bg-subtle/40 p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-caption font-medium text-foreground">
              {t("transactions.bankRuleLivePreviewTitle")}
            </span>
            {matchValue.trim() ? (
              <span className="text-caption text-muted-foreground">
                {totalMatches > 0
                  ? t("transactions.bankRuleLivePreviewSummary", {
                      unreviewed: preview.unreviewedMatches.length,
                      past: preview.pastMatches.length,
                      total: totalMatches,
                    })
                  : t("transactions.bankRuleLivePreviewNone")}
              </span>
            ) : (
              <span className="text-caption text-muted-foreground">
                {t("transactions.bankRuleLivePreviewEmpty")}
              </span>
            )}
          </div>
          {previewSamples.length > 0 ? (
            <ul className="divide-y divide-border/60">
              {previewSamples.map((tx) => {
                const isUnreviewed =
                  tx.reviewable && !isDateLocked(tx.completedDate, company.lockDate);
                return (
                  <li
                    key={tx.id}
                    className="flex items-center justify-between gap-3 py-1.5 text-caption"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-foreground">{tx.description}</div>
                      <div className="text-muted-foreground">
                        {formatDate(tx.completedDate)} · {tx.account}
                        {isUnreviewed ? "" : " · Past"}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {isUnreviewed ? <Badge tone="accent">To review</Badge> : null}
                      <MoneyAmount value={deserializeMoney(tx.amount)} />
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>

        {error ? <Feedback tone="danger" title={error} /> : null}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button type="button" onClick={onClose} disabled={pending}>
            {t("company.cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={pending}>
            {rule ? t("transactions.saveBankRule") : t("transactions.createBankRule")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
