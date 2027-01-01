"use client";

import type { FxRateInput } from "@ambial/core/fx";
import { deserializeMoney, moneyDecimal } from "@ambial/core/money";
import { Plus, Upload } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useId, useMemo, useState } from "react";
import {
  Button,
  ButtonLink,
  EmptyState,
  Feedback,
  NativeSelect,
  PageHeader,
  SearchField,
  Tabs,
} from "@/components/ui";
import { PersonalExpenseDialog } from "@/features/personal-expenses/personal-expense-dialog";
import { CompanyPage } from "@/features/shell/company-page";
import { useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { type BankRule, planBankRuleMatches } from "@/lib/bank-rules";
import {
  hasCompanyPermission,
  isActionAllowed,
  isFeatureAccessible,
} from "@/lib/company-capabilities";
import {
  buildMerchantCategoryHistory,
  suggestCategoryForTransaction,
} from "@/lib/category-suggestions";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import type { PersonalExpense } from "@/lib/personal-expenses";
import { statementProviderLabel } from "@/lib/provider-label";
import { planReceiptAutoMatches } from "@/lib/receipt-matching";
import type { Receipt, ReceiptMatchDismissal } from "@/lib/receipts";
import {
  encodeWalletKey,
  findMatchingWallets,
  type ImportedStatementRow,
} from "@/lib/statement-import";
import type { CompanyWallet } from "@/lib/wallets";
import { BankRuleBatchDialog, type BankRuleBatchRow } from "./bank-rule-batch-dialog";
import { BankRuleDialog, type BankRuleDialogSeed } from "./bank-rule-dialog";
import { BankRulesPanel } from "./bank-rules-panel";
import { ImportedTransactionDetail, statementTypeLabels } from "./imported-transaction-detail";
import { PersonalExpensesTable } from "./personal-expenses-table";
import { canReviewExpense, needsTransactionReview } from "./review-eligibility";
import { matchesTransactionPeriod, reportReturnHref, transactionPeriod } from "./transaction-scope";
import { parseTransactionStatus, statusLabel, transactionStatus } from "./transaction-status";
import { TransactionTable } from "./transaction-table";

export type TransactionWalletOption = {
  key: string;
  walletId?: string;
  displayName: string;
  currency: string;
  sources: Array<{ provider: string; account: string }>;
  label: string;
};

export type ResolvedTransactionWalletFilter = {
  selectedValue: string;
  matchingKeys: readonly string[] | null;
  fallbackOption: { value: string; label: string } | null;
};

export function buildTransactionWalletOptions(
  periodTransactions: readonly ImportedStatementRow[],
  allTransactions: readonly ImportedStatementRow[] = periodTransactions,
  companyWallets: readonly CompanyWallet[] = [],
  includeAllCompanyWallets = false,
): TransactionWalletOption[] {
  const sourcesByKey = new Map<string, Map<string, { provider: string; account: string }>>();
  const walletMetaByKey = new Map<
    string,
    { walletId?: string; displayName: string; currency: string }
  >();

  // Seed authoritative durable wallets and all linked wallet_source mappings first so zero-transaction
  // sources (such as a newly connected live feed) resolve identically to Bank accounts.
  for (const cw of companyWallets) {
    const key = cw.id;
    walletMetaByKey.set(key, {
      walletId: cw.id,
      displayName: cw.name,
      currency: cw.currency,
    });
    const map = sourcesByKey.get(key) ?? new Map<string, { provider: string; account: string }>();
    for (const src of cw.sources) {
      const srcKey = `${src.provider}\0${src.accountName}`;
      if (!map.has(srcKey)) {
        map.set(srcKey, { provider: src.provider, account: src.accountName });
      }
    }
    sourcesByKey.set(key, map);
  }

  for (const row of allTransactions) {
    const key = encodeWalletKey({
      walletId: row.walletId,
      provider: row.provider,
      account: row.account,
      currency: row.amount.currency,
    });
    if (!walletMetaByKey.has(key)) {
      walletMetaByKey.set(key, {
        walletId: row.walletId,
        displayName: row.walletName ?? row.account,
        currency: row.amount.currency,
      });
    }
    const map = sourcesByKey.get(key) ?? new Map<string, { provider: string; account: string }>();
    const srcKey = `${row.provider}\0${row.account}`;
    if (!map.has(srcKey)) {
      map.set(srcKey, { provider: row.provider, account: row.account });
    }
    sourcesByKey.set(key, map);
  }

  const rawOptions: Array<Omit<TransactionWalletOption, "label">> = [];
  const seenKeys = new Set<string>();
  const addOption = (
    key: string,
    fallback: { walletId?: string; displayName: string; currency: string },
  ) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const meta = walletMetaByKey.get(key) ?? fallback;
    const sources = [...(sourcesByKey.get(key)?.values() ?? [])].sort((a, b) =>
      `${a.provider}:${a.account}`.localeCompare(`${b.provider}:${b.account}`),
    );
    rawOptions.push({
      key,
      walletId: meta.walletId,
      displayName: meta.displayName,
      currency: meta.currency,
      sources,
    });
  };

  for (const row of periodTransactions) {
    const key = encodeWalletKey({
      walletId: row.walletId,
      provider: row.provider,
      account: row.account,
      currency: row.amount.currency,
    });
    addOption(key, {
      walletId: row.walletId,
      displayName: row.walletName ?? row.account,
      currency: row.amount.currency,
    });
  }

  if (includeAllCompanyWallets) {
    for (const cw of companyWallets) {
      addOption(cw.id, { walletId: cw.id, displayName: cw.name, currency: cw.currency });
    }
  }

  const nameCurrencyCounts = new Map<string, number>();
  for (const option of rawOptions) {
    const k = `${option.displayName}\0${option.currency}`;
    nameCurrencyCounts.set(k, (nameCurrencyCounts.get(k) ?? 0) + 1);
  }

  return rawOptions.map((option) => {
    const isDuplicate =
      (nameCurrencyCounts.get(`${option.displayName}\0${option.currency}`) ?? 0) > 1;
    if (!isDuplicate) {
      return { ...option, label: `${option.displayName} · ${option.currency}` };
    }
    const sourceDetail = option.sources
      .map((src) => `${statementProviderLabel(src.provider)}: ${src.account}`)
      .join(", ");
    return {
      ...option,
      label: sourceDetail
        ? `${option.displayName} · ${option.currency} (${sourceDetail})`
        : `${option.displayName} · ${option.currency}`,
    };
  });
}

function describeLegacyWalletParam(raw: string, suffix?: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length === 3) {
      const [provider, account, currency] = parsed;
      const base = `${String(account)} · ${String(currency)} (${statementProviderLabel(String(provider))})`;
      return suffix ? `${base} (${suffix})` : base;
    }
    if (Array.isArray(parsed) && parsed.length === 2) {
      const [account, currency] = parsed;
      const base = `${String(account)} · ${String(currency)}`;
      return suffix ? `${base} (${suffix})` : base;
    }
  } catch {
    // Non-JSON wallet parameter
  }
  return suffix ? `${raw} (${suffix})` : raw;
}

export function resolveTransactionWalletFilter(
  rawWalletParam: string,
  periodOptions: readonly TransactionWalletOption[],
  allOptions: readonly TransactionWalletOption[] = periodOptions,
): ResolvedTransactionWalletFilter {
  if (!rawWalletParam) {
    return { selectedValue: "", matchingKeys: null, fallbackOption: null };
  }
  const periodKeys = new Set(periodOptions.map((option) => option.key));
  const candidates = allOptions.map((option) => ({
    option,
    walletId: option.walletId,
    provider: option.sources[0]?.provider,
    account: option.displayName,
    currency: option.currency,
    sources: option.sources,
  }));
  // Resolve wallet identity against ALL known company wallets (independent of period visibility)
  // using strict precedence: exact durable key -> exact 3-part source tuple -> 2-part source -> 2-part display name.
  const matched = findMatchingWallets(rawWalletParam, candidates);
  if (matched.length === 1 && matched[0]) {
    const target = matched[0].option;
    return {
      selectedValue: target.key,
      matchingKeys: [target.key],
      fallbackOption: periodKeys.has(target.key)
        ? null
        : { value: target.key, label: target.label },
    };
  }
  if (matched.length > 1) {
    return {
      selectedValue: rawWalletParam,
      matchingKeys: matched.map((item) => item.option.key),
      fallbackOption: {
        value: rawWalletParam,
        label: describeLegacyWalletParam(rawWalletParam, "multiple wallets"),
      },
    };
  }
  return {
    selectedValue: rawWalletParam,
    matchingKeys: [],
    fallbackOption: {
      value: rawWalletParam,
      label: describeLegacyWalletParam(rawWalletParam),
    },
  };
}

export function TransactionsScreen({
  companyId,
  transactions,
  companyWallets = [],
  categories,
  receipts = [],
  personalExpenses = [],
  dismissals = [],
  fxRates = [],
  bankRules = [],
}: {
  companyId: string;
  transactions: ImportedStatementRow[];
  companyWallets?: readonly CompanyWallet[];
  categories: ExpenseCategoryChoice[];
  receipts?: Receipt[];
  personalExpenses?: PersonalExpense[];
  dismissals?: ReceiptMatchDismissal[];
  fxRates?: FxRateInput[];
  bankRules?: BankRule[];
}) {
  const params = useSearchParams();
  const period = transactionPeriod(params);
  const returnHref = reportReturnHref(companyId, params.get("returnTo"), period);
  const periodTransactions = transactions.filter((row) =>
    matchesTransactionPeriod(row.completedDate, period),
  );
  const periodPersonalExpenses = personalExpenses.filter((expense) =>
    matchesTransactionPeriod(expense.date, period),
  );
  const { company, capabilities } = useShell();
  const companyName = company.name;
  const canWriteBooks = hasCompanyPermission(capabilities.role, "bookkeeping.write");
  const canRecordPersonalExpense = isActionAllowed(capabilities.personalExpenses.create);
  const showPersonalExpenses =
    isFeatureAccessible(capabilities.personalExpenses.view) || personalExpenses.length > 0;
  const router = useRouter();
  const [recording, setRecording] = useState(false);
  const [ruleDialog, setRuleDialog] = useState<
    { mode: "create"; seed?: BankRuleDialogSeed | null } | { mode: "edit"; rule: BankRule } | null
  >(null);
  const [batchReviewOpen, setBatchReviewOpen] = useState(false);
  const id = useId();
  const [notice, setNotice] = useState<{ tone: "success" | "warning"; message: string } | null>(
    null,
  );
  const view =
    showPersonalExpenses && (params.get("personalExpense") || params.get("view") === "personal")
      ? "personal"
      : params.get("view") === "review"
        ? "review"
        : params.get("view") === "rules"
          ? "rules"
          : "all";
  const query = params.get("q") ?? "";
  const wallet = params.get("wallet") ?? "";
  const receiptFilterParam = params.get("receipt");
  const receiptFilter =
    receiptFilterParam === "missing" || receiptFilterParam === "ready" ? receiptFilterParam : "";
  const base = `/app/companies/${companyId}`;
  const linkedReceiptTxIds = useMemo(
    () =>
      new Set(
        receipts.flatMap((receipt) => (receipt.transactionId ? [receipt.transactionId] : [])),
      ),
    [receipts],
  );
  const receiptMatchPlan = useMemo(
    () => planReceiptAutoMatches(receipts, transactions, { dismissals, fxRates }),
    [receipts, transactions, dismissals, fxRates],
  );
  const receiptReadyIds = useMemo(
    () => new Set(receiptMatchPlan.byTransactionId.keys()),
    [receiptMatchPlan],
  );
  const ruleMatchPlan = useMemo(
    () =>
      planBankRuleMatches(periodTransactions, bankRules, categories, {
        lockDate: company.lockDate,
        vatSettings: company.vatSettings,
      }),
    [periodTransactions, bankRules, categories, company.lockDate, company.vatSettings],
  );
  const allWalletOptions = useMemo(
    () => buildTransactionWalletOptions(transactions, transactions, companyWallets, true),
    [transactions, companyWallets],
  );
  const walletOptions = useMemo(
    () => buildTransactionWalletOptions(periodTransactions, transactions, companyWallets, false),
    [periodTransactions, transactions, companyWallets],
  );
  const resolvedWallet = useMemo(
    () => resolveTransactionWalletFilter(wallet, walletOptions, allWalletOptions),
    [wallet, walletOptions, allWalletOptions],
  );
  const pendingCount = periodTransactions.filter(needsTransactionReview).length;
  const status = parseTransactionStatus(params.get("status"));
  const viewRows =
    view === "review" ? periodTransactions.filter(needsTransactionReview) : periodTransactions;
  const statuses = new Set(viewRows.map(transactionStatus));
  if (status) statuses.add(status);
  const search = query.trim().toLocaleLowerCase();
  const rows = viewRows.filter(
    (row) =>
      (!status || transactionStatus(row) === status) &&
      (!receiptFilter ||
        (receiptFilter === "missing" &&
          !linkedReceiptTxIds.has(row.id) &&
          (canReviewExpense(row) || Boolean(row.expenseCategory))) ||
        (receiptFilter === "ready" && receiptReadyIds.has(row.id))) &&
      (resolvedWallet.matchingKeys === null ||
        resolvedWallet.matchingKeys.includes(
          encodeWalletKey({
            walletId: row.walletId,
            provider: row.provider,
            account: row.account,
            currency: row.amount.currency,
          }),
        )) &&
      [
        row.description,
        row.reference,
        row.account,
        row.amount.currency,
        statementTypeLabels[row.type] ?? row.type,
        moneyDecimal(deserializeMoney(row.amount)),
      ]
        .join(" ")
        .toLocaleLowerCase()
        .includes(search),
  );
  const selected = rows.find((row) => row.id === params.get("item"));
  const selectedRuleMatch = selected
    ? (ruleMatchPlan.byTransactionId.get(selected.id) ?? null)
    : null;
  const batchMatchRows = useMemo<BankRuleBatchRow[]>(
    () =>
      view === "review"
        ? rows.flatMap((row) => {
            const match = ruleMatchPlan.byTransactionId.get(row.id);
            return match ? [{ transaction: row, match }] : [];
          })
        : [],
    [view, rows, ruleMatchPlan],
  );
  const categoryHistory = useMemo(
    () => buildMerchantCategoryHistory(transactions, categories),
    [transactions, categories],
  );
  const selectedCategorySuggestion = selected
    ? suggestCategoryForTransaction(selected, categoryHistory)
    : null;

  function href(changes: Record<string, string | undefined>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (!value) next.delete(key);
      else next.set(key, value);
    }
    const suffix = next.toString();
    return `${base}/transactions${suffix ? `?${suffix}` : ""}`;
  }
  function update(changes: Record<string, string | undefined>) {
    window.history.replaceState(null, "", href(changes));
  }
  function advanceAfterCompletion(options?: { preserveNotice?: boolean }) {
    if (view !== "review" || !selected) {
      update({ item: undefined });
      return;
    }
    const index = rows.findIndex((row) => row.id === selected.id);
    const nextRow = rows[index + 1] ?? rows[index - 1];
    if (nextRow) {
      update({ item: nextRow.id });
    } else {
      update({ item: undefined });
      if (!options?.preserveNotice) {
        setNotice({ tone: "success", message: t("transactions.allReviewed") });
      }
    }
  }

  return (
    <CompanyPage>
      <PageHeader
        title={t("transactions.transactions")}
        actions={
          canRecordPersonalExpense || canWriteBooks ? (
            <>
              {canRecordPersonalExpense && (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon={<Plus />}
                  onClick={() => setRecording(true)}
                >
                  {t("transactions.recordPersonalExpense")}
                </Button>
              )}
              {canWriteBooks && (
                <ButtonLink
                  href={`${base}/bank-accounts/import`}
                  size="sm"
                  variant="primary"
                  leadingIcon={<Upload />}
                >
                  {t("transactions.importStatement")}
                </ButtonLink>
              )}
            </>
          ) : undefined
        }
      />
      {period ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <p className="text-caption text-muted-foreground">
            {t("transactions.dateScope", {
              from: formatDate(period.from),
              to: formatDate(period.to),
            })}
          </p>
          {returnHref && (
            <ButtonLink href={returnHref} size="sm" variant="ghost" prefetch={false}>
              {t("transactions.backToReport")}
            </ButtonLink>
          )}
        </div>
      ) : period === null ? (
        <Feedback tone="danger" title={t("transactions.invalidReportPeriod")} className="mb-4">
          {t("transactions.invalidReportPeriodHelp")}
        </Feedback>
      ) : null}
      <Tabs
        idPrefix="transactions"
        aria-label={t("transactions.transactionViews")}
        value={view}
        onChange={(next) =>
          update({
            view: next === "all" ? undefined : next,
            status: undefined,
            personalExpense: undefined,
            item: undefined,
          })
        }
        items={[
          { id: "review", label: t("transactions.reviewTab", { count: pendingCount }) },
          { id: "all", label: t("transactions.allTab", { count: periodTransactions.length }) },
          ...(showPersonalExpenses
            ? [
                {
                  id: "personal",
                  label: t("transactions.personalExpensesTab", {
                    count: periodPersonalExpenses.length,
                  }),
                },
              ]
            : []),
          { id: "rules", label: t("transactions.rulesTab", { count: bankRules.length }) },
        ]}
      />
      <div
        id={`transactions-panel-${view}`}
        role="tabpanel"
        aria-labelledby={`transactions-tab-${view}`}
        className="pt-4"
      >
        {notice && <Feedback tone={notice.tone} title={notice.message} className="mb-4" />}
        {view === "personal" ? (
          <PersonalExpensesTable
            companyId={companyId}
            expenses={periodPersonalExpenses}
            receipts={receipts}
            selectedId={params.get("personalExpense")}
            hrefFor={(id) => href({ view: "personal", personalExpense: id })}
            onClose={() => update({ view: "personal", personalExpense: undefined })}
          />
        ) : view === "rules" ? (
          <BankRulesPanel
            companyId={companyId}
            rules={bankRules}
            unreviewedCountByRuleId={ruleMatchPlan.unreviewedCountByRuleId}
            onCreateRule={() => setRuleDialog({ mode: "create" })}
            onEditRule={(rule) => setRuleDialog({ mode: "edit", rule })}
            onChanged={(message) => setNotice({ tone: "success", message })}
          />
        ) : (
          <>
            {canWriteBooks && view === "review" && batchMatchRows.length > 0 ? (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-subtle/60 px-4 py-3">
                <div className="min-w-0">
                  <div className="text-body font-medium text-foreground">
                    {t("transactions.bankRuleBatchBannerTitle", {
                      count: batchMatchRows.length,
                    })}
                  </div>
                  <p className="text-caption text-muted-foreground">
                    {t("transactions.bankRuleBatchBannerDescription")}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => update({ view: "rules", item: undefined })}
                  >
                    {t("transactions.bankRuleManageRules")}
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => setBatchReviewOpen(true)}>
                    {t("transactions.bankRuleReviewMatches")}
                  </Button>
                </div>
              </div>
            ) : null}
            <div className="mb-4 flex flex-wrap gap-2">
              <SearchField
                label={t("transactions.searchTransactions")}
                placeholder={t("transactions.searchDescriptionReferenceOrAmount")}
                value={query}
                onChange={(event) => update({ q: event.currentTarget.value, item: undefined })}
                className="min-w-[220px] flex-1 sm:max-w-[340px]"
              />
              <label htmlFor={id} className="sr-only">
                {t("transactions.account")}
              </label>
              <NativeSelect
                id={id}
                value={resolvedWallet.selectedValue}
                onChange={(event) => update({ wallet: event.currentTarget.value, item: undefined })}
                className="w-auto max-w-full"
              >
                <option value="">{t("transactions.allAccounts")}</option>
                {resolvedWallet.fallbackOption ? (
                  <option value={resolvedWallet.fallbackOption.value}>
                    {resolvedWallet.fallbackOption.label}
                  </option>
                ) : null}
                {walletOptions.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))}
              </NativeSelect>
              <NativeSelect
                aria-label={t("transactions.status")}
                value={status ?? ""}
                className="w-auto max-w-full"
                onChange={(event) => update({ status: event.currentTarget.value, item: undefined })}
              >
                <option value="">{t("transactions.allStatuses")}</option>
                {[...statuses]
                  .sort((a, b) => statusLabel(a).localeCompare(statusLabel(b)))
                  .map((option) => (
                    <option key={option} value={option}>
                      {statusLabel(option)}
                    </option>
                  ))}
              </NativeSelect>
              <NativeSelect
                aria-label={t("transactions.receiptFilterLabel")}
                value={receiptFilter}
                className="w-auto max-w-full"
                onChange={(event) =>
                  update({ receipt: event.currentTarget.value, item: undefined })
                }
              >
                <option value="">{t("transactions.allReceiptStatuses")}</option>
                <option value="missing">{t("transactions.missingReceipt")}</option>
                <option value="ready">{t("transactions.receiptReady")}</option>
              </NativeSelect>
            </div>
            {rows.length ? (
              <TransactionTable
                key={JSON.stringify([
                  companyId,
                  view,
                  wallet,
                  status,
                  receiptFilter,
                  search,
                  period,
                ])}
                rows={rows}
                review={view === "review"}
                selected={selected}
                hrefFor={(row) => href({ item: row.id === selected?.id ? undefined : row.id })}
                dismissDetail={() => update({ item: undefined })}
                detail={
                  selected && (
                    <ImportedTransactionDetail
                      key={`${selected.id}:${selected.evidenceHash}:${receipts
                        .filter((r) => r.transactionId === selected.id)
                        .map((r) => r.id)
                        .join(
                          ",",
                        )}:${selectedRuleMatch?.rule.id ?? ""}:${selectedRuleMatch?.rule.updatedAt ?? ""}`}
                      companyId={companyId}
                      companyName={companyName}
                      categories={categories}
                      receipts={receipts}
                      receiptSuggestions={receiptMatchPlan.byTransactionId.get(selected.id) ?? []}
                      row={selected}
                      suggestedCategory={selectedCategorySuggestion}
                      matchedRule={selectedRuleMatch}
                      onEditRule={(rule) => setRuleDialog({ mode: "edit", rule })}
                      onCreateRuleFromExpense={(seed) => setRuleDialog({ mode: "create", seed })}
                      onNotice={setNotice}
                      onClose={() => update({ item: undefined })}
                      onCompleted={advanceAfterCompletion}
                    />
                  )
                }
                categories={categories}
                categoryHistory={categoryHistory}
                receiptReadyIds={receiptReadyIds}
                ruleMatchesByTxId={ruleMatchPlan.byTransactionId}
                onDepositsRecorded={(count) =>
                  setNotice({ tone: "success", message: t("bulkDeposits.recorded", { count }) })
                }
                onCategoriesChanged={(count) =>
                  setNotice({
                    tone: "success",
                    message: t("transactions.categoriesChanged", { count }),
                  })
                }
                onRecorded={(count) =>
                  setNotice({
                    tone: "success",
                    message: t("transactions.expensesRecorded", { count }),
                  })
                }
              />
            ) : transactions.length === 0 ? (
              <EmptyState
                className="rounded-lg border border-border"
                title={t("transactions.noTransactionsImported")}
                description={
                  canWriteBooks
                    ? t("transactions.importStatementHelp")
                    : t("transactions.importStatementHelpViewer")
                }
                icon={<Upload />}
                action={
                  canWriteBooks ? (
                    <ButtonLink
                      href={`${base}/bank-accounts/import`}
                      variant="primary"
                      leadingIcon={<Upload />}
                    >
                      {t("transactions.importStatement")}
                    </ButtonLink>
                  ) : undefined
                }
              />
            ) : period !== null &&
              view === "review" &&
              !query &&
              !wallet &&
              !status &&
              !receiptFilter ? (
              <EmptyState
                className="rounded-lg border border-border"
                title={t("transactions.noTransactionsToReview")}
                description={t("transactions.reviewQueueHelp")}
                action={
                  <ButtonLink href={href({ view: undefined, item: undefined })} scroll={false}>
                    {t("transactions.viewAllTransactions")}
                  </ButtonLink>
                }
              />
            ) : (
              <EmptyState
                className="rounded-lg border border-border"
                title={t("transactions.noTransactionsMatchTheseFilters")}
                description={t("transactions.tryAnotherAccountOrSearchTerm")}
                action={
                  <ButtonLink
                    href={href({
                      q: undefined,
                      wallet: undefined,
                      status: undefined,
                      receipt: undefined,
                      item: undefined,
                      ...(period === null
                        ? {
                            from: undefined,
                            to: undefined,
                            reviewScope: undefined,
                            returnTo: undefined,
                          }
                        : {}),
                    })}
                    scroll={false}
                  >
                    {t("transactions.clearFilters")}
                  </ButtonLink>
                }
              />
            )}
          </>
        )}
      </div>
      {canRecordPersonalExpense && recording && (
        <PersonalExpenseDialog
          companyId={companyId}
          companyName={companyName}
          categories={categories}
          onClose={() => setRecording(false)}
          onRecorded={(expense) => {
            setRecording(false);
            update({ view: "personal", personalExpense: expense.id, item: undefined });
            router.refresh();
          }}
        />
      )}
      {canWriteBooks && ruleDialog ? (
        <BankRuleDialog
          companyId={companyId}
          rule={ruleDialog.mode === "edit" ? ruleDialog.rule : null}
          seed={ruleDialog.mode === "create" ? ruleDialog.seed : null}
          categories={categories}
          transactions={transactions}
          onClose={() => setRuleDialog(null)}
          onSaved={(_saved, mode) => {
            setRuleDialog(null);
            setNotice({
              tone: "success",
              message:
                mode === "update"
                  ? t("transactions.bankRuleUpdated")
                  : t("transactions.bankRuleCreated"),
            });
            router.refresh();
          }}
        />
      ) : null}
      {canWriteBooks && batchReviewOpen && batchMatchRows.length > 0 ? (
        <BankRuleBatchDialog
          companyId={companyId}
          matches={batchMatchRows}
          receipts={receipts}
          onClose={() => setBatchReviewOpen(false)}
          onApplied={(count) => {
            setBatchReviewOpen(false);
            setNotice({
              tone: "success",
              message: t("transactions.bankRuleBatchRecorded", { count }),
            });
            router.refresh();
          }}
        />
      ) : null}
    </CompanyPage>
  );
}
