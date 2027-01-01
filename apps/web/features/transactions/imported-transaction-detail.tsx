"use client";

import { deserializeMoney } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  DetailPanel,
  Feedback,
  NativeSelect,
  SummaryList,
  TextField,
} from "@/components/ui";
import { useShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { rich } from "@/i18n/rich";
import { type BankRule, type BankRuleMatch, suggestRuleMatchValue } from "@/lib/bank-rules";
import {
  canRecordVatOn,
  hasCompanyPermission,
  isActionAllowed,
  isActionVisible,
} from "@/lib/company-capabilities";
import type { CategorySuggestion } from "@/lib/category-suggestions";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import { defaultCounterpartyForActor, eligibleDirectorLoanParties } from "@/lib/parties";
import { statementSourceAttribution } from "@/lib/provider-label";
import { isDateLocked } from "@/lib/period-locks";
import {
  suggestExpenseHintsFromReceipts,
  type TransactionReceiptSuggestion,
} from "@/lib/receipt-matching";
import type { Receipt } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { MAX_TREATMENT_NOTE_LENGTH } from "@/lib/treatments";
import { getCountryVatRates } from "@/lib/vat";

import type { BankRuleDialogSeed } from "./bank-rule-dialog";
import {
  BankTreatmentDialog,
  ReversalHistorySection,
  ReverseClassificationDialog,
  type ReverseClassificationTarget,
  sameReverseTarget,
  treatmentLabel,
} from "./bank-treatment-dialog";
import {
  CategoryChangeDialog,
  CategoryChangeFields,
  canChangeCategory,
} from "./category-change-review";
import { DirectorLoanRepaymentDialog } from "./director-loan-repayment-dialog";
import { ExpenseReviewFields } from "./expense-review-fields";
import { ImportedExpenseDialog } from "./imported-expense-dialog";
import { ImportedPaymentDetail } from "./imported-payment-detail";
import { ImportedStatementEvidence } from "./imported-statement-evidence";
import { TransactionReceipts } from "./transaction-receipts";
import { transactionStatusLabel } from "./transaction-status";

export const statementTypeLabels: Record<string, string> = {
  CARD_PAYMENT: t("transactions.cardPayment"),
  CARD_REFUND: t("transactions.cardRefund"),
  REFUND: t("transactions.refund"),
  TOPUP: t("transactions.moneyReceived"),
  TRANSFER: t("transactions.bankTransfer"),
  EXCHANGE: t("transactions.currencyExchange"),
  FEE: t("transactions.accountFee"),
  DEBIT: t("transactions.moneyOut"),
  CREDIT: t("transactions.moneyIn"),
};

export function ImportedTransactionDetail(
  props: Parameters<typeof ImportedOtherTransactionDetail>[0],
) {
  const isIncoming =
    props.row.paymentEligible ||
    props.row.matchedInvoice ||
    props.row.matchedStripePayout ||
    props.row.directorLoan ||
    props.row.treatment?.kind === "other-income" ||
    props.row.treatment?.kind === "expense-refund" ||
    props.row.treatment?.kind === "owner-capital" ||
    Boolean(
      props.row.eligibleTreatments?.some(
        (kind) => kind === "other-income" || kind === "expense-refund" || kind === "owner-capital",
      ),
    );
  if (isIncoming)
    return (
      <ImportedPaymentDetail
        companyId={props.companyId}
        companyName={props.companyName}
        row={props.row}
        categories={props.categories}
        receipts={props.receipts}
        receiptSuggestions={props.receiptSuggestions}
        onClose={props.onClose}
        onCompleted={props.onCompleted}
      />
    );
  return <ImportedOtherTransactionDetail {...props} />;
}

function ImportedOtherTransactionDetail({
  companyId,
  companyName,
  row,
  categories,
  suggestedCategory = null,
  matchedRule = null,
  onEditRule,
  onCreateRuleFromExpense,
  onNotice,
  onClose,
  onCompleted,
  receipts = [],
  receiptSuggestions,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  categories: ExpenseCategoryChoice[];
  suggestedCategory?: CategorySuggestion | null;
  matchedRule?: BankRuleMatch | null;
  onEditRule?: (rule: BankRule) => void;
  onCreateRuleFromExpense?: (seed: BankRuleDialogSeed) => void;
  onNotice?: (notice: { tone: "success" | "warning"; message: string }) => void;
  onClose: () => void;
  onCompleted?: (options?: { preserveNotice?: boolean }) => void;
  receipts?: Receipt[];
  receiptSuggestions?: TransactionReceiptSuggestion[];
}) {
  const router = useRouter();
  const [changingCategory, setChangingCategory] = useState(false);
  const [categoryChangeReview, setCategoryChangeReview] = useState<ExpenseCategoryChoice | null>(
    null,
  );
  const id = useId();
  const { company, capabilities, parties, partiesLoaded, currentUserId } = useShell();
  const canWriteBooks = hasCompanyPermission(capabilities.role, "bookkeeping.write");
  const directorParties = eligibleDirectorLoanParties(parties);
  const defaultDirector = defaultCounterpartyForActor(parties, currentUserId);
  const repaymentOptionLabel =
    !partiesLoaded ||
    (directorParties.length === 1 &&
      Boolean(defaultDirector && currentUserId && defaultDirector.linkedUserId === currentUserId))
      ? t("transactions.theCompanyPaidMeBack")
      : t("transactions.directorLoanRepaymentOption");
  const [treatment, setTreatment] = useState("expense");
  const [treatmentNote, setTreatmentNote] = useState("");
  const [treatmentConfirmation, setTreatmentConfirmation] = useState<
    "dividend" | "owner-drawings" | "tax-payment" | null
  >(null);
  const [reverseTarget, setReverseTarget] = useState<ReverseClassificationTarget | null>(null);
  const [repaymentConfirmation, setRepaymentConfirmation] = useState(false);
  const [localRepayment, setLocalRepayment] = useState(false);
  const repayment = row.directorLoanRepayment || localRepayment;
  const activeTreatment = row.treatment ?? null;
  const canConfirmDividend = isActionAllowed(capabilities.dividends.create);
  const canRepay = Boolean(
    row.repaymentEligible &&
      isActionAllowed(capabilities.directorLoans.create) &&
      !repayment &&
      !row.expenseCategory &&
      !activeTreatment,
  );
  const canDividend = Boolean(
    canWriteBooks &&
      isActionVisible(capabilities.dividends.create) &&
      !activeTreatment &&
      !repayment &&
      row.eligibleTreatments?.includes("dividend"),
  );
  const canOwnerDrawings = Boolean(
    isActionAllowed(capabilities.ownerEquity.create) &&
      !activeTreatment &&
      !repayment &&
      row.eligibleTreatments?.includes("owner-drawings"),
  );
  const canTaxPayment = Boolean(
    canWriteBooks &&
      !activeTreatment &&
      !repayment &&
      row.eligibleTreatments?.includes("tax-payment"),
  );
  const vatEligibleForDate = canRecordVatOn(company, row.completedDate, capabilities.role);
  const vatUnavailableBeforeRegistration =
    isActionAllowed(capabilities.vat.record) &&
    !vatEligibleForDate &&
    Boolean(company.vatSettings?.effectiveFrom);
  const vatRates = vatEligibleForDate
    ? getCountryVatRates(company.businessProfile?.countryCode)
    : [];
  const linkedReceipts = receipts.filter((item) => item.transactionId === row.id);
  const receiptHints = row.expenseCategory
    ? {}
    : suggestExpenseHintsFromReceipts(row, linkedReceipts, vatRates);
  const [expenseDescription, setExpenseDescription] = useState(
    row.expenseCategory
      ? ""
      : (matchedRule?.rule.expenseDescription ?? receiptHints.description ?? ""),
  );
  const [category, setCategory] = useState<string>(
    row.expenseCategory
      ? ""
      : (matchedRule?.rule.categoryId ?? suggestedCategory?.categoryId ?? ""),
  );
  const [vatRateId, setVatRateId] = useState<string>(
    row.expenseCategory ? "" : (receiptHints.vatRateId ?? matchedRule?.effectiveVatRateId ?? ""),
  );
  const [confirmationCategory, setConfirmationCategory] = useState<ExpenseCategoryChoice | null>(
    null,
  );
  const selectedVatRate = vatRates.find((rate) => rate.id === vatRateId);
  const expense = row.expenseAmount ? deserializeMoney(row.expenseAmount) : null;
  const selectedCategory = categories.find((item) => item.id === category);
  const lockDate = company.lockDate ?? null;
  const locked = isDateLocked(row.completedDate, lockDate);
  const canApprove =
    canWriteBooks &&
    !locked &&
    row.reviewable &&
    !row.expenseCategory &&
    !repayment &&
    !activeTreatment &&
    expense !== null;
  const liveReverseTarget: ReverseClassificationTarget | null = activeTreatment
    ? {
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        completedDate: row.completedDate,
        description: row.description,
        row,
        mode: { kind: "treatment", treatmentId: activeTreatment.id },
      }
    : repayment && row.directorLoanRepaymentId
      ? {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          completedDate: row.completedDate,
          description: row.description,
          row,
          mode: { kind: "loan-repayment", recordId: row.directorLoanRepaymentId },
        }
      : row.expenseCategory && row.expenseApprovalGeneration !== undefined
        ? {
            transactionId: row.id,
            evidenceHash: row.evidenceHash,
            completedDate: row.completedDate,
            description: row.description,
            row,
            mode: { kind: "expense", approvalGeneration: row.expenseApprovalGeneration },
          }
        : null;
  const hasMultiplePurposes =
    !locked &&
    !activeTreatment &&
    !repayment &&
    !row.expenseCategory &&
    (canRepay || canDividend || canOwnerDrawings || canTaxPayment);
  const reviewingRepayment = !locked && canRepay && treatment === "repayment";
  const reviewingDividend = !locked && canDividend && treatment === "dividend";
  const reviewingOwnerDrawings = !locked && canOwnerDrawings && treatment === "owner-drawings";
  const reviewingTaxPayment = !locked && canTaxPayment && treatment === "tax-payment";

  return (
    <>
      <DetailPanel
        title={row.description}
        eyebrow={statementTypeLabels[row.type] ?? row.type}
        meta={
          <div className="flex flex-wrap items-center gap-2">
            {formatDate(row.completedDate)}
            <Badge
              tone={
                repayment || row.expenseCategory || activeTreatment
                  ? "success"
                  : row.reviewable || row.repaymentEligible || row.eligibleTreatments?.length
                    ? "warning"
                    : "neutral"
              }
            >
              {repayment
                ? t("transactions.loanRepayment")
                : activeTreatment
                  ? treatmentLabel(activeTreatment.kind)
                  : transactionStatusLabel(row)}
            </Badge>
          </div>
        }
        footer={
          locked || !canWriteBooks ? undefined : activeTreatment ||
            (repayment && row.directorLoanRepaymentId) ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => liveReverseTarget && setReverseTarget(liveReverseTarget)}
            >
              {t("transactions.reverseClassification")}
            </Button>
          ) : canChangeCategory(row) ? (
            changingCategory ? (
              <Button
                variant="primary"
                disabled={!selectedCategory || selectedCategory.id === row.expenseCategory}
                onClick={() => selectedCategory && setCategoryChangeReview({ ...selectedCategory })}
              >
                {t("transactions.reviewCategoryChange")}
              </Button>
            ) : (
              <>
                <Button onClick={() => setChangingCategory(true)}>
                  {t("transactions.changeCategory")}
                </Button>
                {liveReverseTarget && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setReverseTarget(liveReverseTarget)}
                  >
                    {t("transactions.reverseClassification")}
                  </Button>
                )}
              </>
            )
          ) : reviewingRepayment ? (
            <Button variant="primary" onClick={() => setRepaymentConfirmation(true)}>
              {t("transactions.reviewRepayment")}
            </Button>
          ) : reviewingDividend && canConfirmDividend ? (
            <Button variant="primary" onClick={() => setTreatmentConfirmation("dividend")}>
              {t("transactions.reviewDividend")}
            </Button>
          ) : reviewingOwnerDrawings ? (
            <Button variant="primary" onClick={() => setTreatmentConfirmation("owner-drawings")}>
              {t("transactions.reviewOwnerDrawings")}
            </Button>
          ) : reviewingTaxPayment ? (
            <Button variant="primary" onClick={() => setTreatmentConfirmation("tax-payment")}>
              {t("transactions.reviewTaxPayment")}
            </Button>
          ) : canApprove && !reviewingDividend ? (
            <Button
              variant="primary"
              disabled={!selectedCategory}
              onClick={() => {
                if (selectedCategory) setConfirmationCategory({ ...selectedCategory });
              }}
            >
              {t("transactions.reviewExpense")}
            </Button>
          ) : undefined
        }
        onClose={onClose}
        className="lg:max-h-[calc(100dvh-32px)]"
      >
        <div className="grid gap-5">
          {locked && lockDate ? (
            <Feedback
              tone="info"
              title={t("company.lockDateBannerTitle", { date: formatDate(lockDate) })}
            >
              <p className="mb-2">{t("company.lockDateBannerTransactionBody")}</p>
              <ButtonLink href={`/app/companies/${companyId}/settings#lock-date`} size="sm">
                {t("company.lockDateManageAction")}
              </ButtonLink>
            </Feedback>
          ) : null}
          {hasMultiplePurposes && (
            <div className="grid gap-2">
              <label htmlFor={id} className="text-body font-medium">
                {t("transactions.whatWasThisPaymentFor")}
              </label>
              <NativeSelect
                id={id}
                value={treatment}
                onChange={(event) => setTreatment(event.currentTarget.value)}
              >
                <option value="expense">
                  {canApprove ? t("transactions.anExpense") : t("transactions.chooseAPurpose")}
                </option>
                {canRepay && <option value="repayment">{repaymentOptionLabel}</option>}
                {canDividend && <option value="dividend">{t("transactions.aDividend")}</option>}
                {canOwnerDrawings && (
                  <option value="owner-drawings">{t("transactions.anOwnerDrawing")}</option>
                )}
                {canTaxPayment && (
                  <option value="tax-payment">{t("transactions.aTaxPayment")}</option>
                )}
              </NativeSelect>
            </div>
          )}
          {activeTreatment && (
            <>
              <Feedback tone="success" title={treatmentLabel(activeTreatment.kind)}>
                {t("transactions.classificationRecorded")}
              </Feedback>
              {activeTreatment.note ? (
                <SummaryList
                  items={[{ label: t("transactions.noteOptional"), value: activeTreatment.note }]}
                />
              ) : null}
            </>
          )}
          {repayment && (
            <Feedback tone="success" title={t("transactions.loanRepaymentRecorded")}>
              {rich("transactions.repaymentRecordedDetail", {
                amount: (
                  <MoneyAmount
                    value={{
                      currency: row.amount.currency,
                      minorUnits: -BigInt(row.amount.minorUnits),
                    }}
                  />
                ),
              })}
            </Feedback>
          )}
          {reviewingRepayment && (
            <p className="text-body">{t("transactions.repaymentReviewHelp")}</p>
          )}
          {reviewingDividend &&
            (canConfirmDividend ? (
              <div className="grid gap-4">
                <p className="text-body text-muted-foreground">{t("transactions.dividendHelp")}</p>
                <TextField
                  id={`${id}-note`}
                  label={t("transactions.noteOptional")}
                  placeholder={t("transactions.notePlaceholder")}
                  maxLength={MAX_TREATMENT_NOTE_LENGTH}
                  value={treatmentNote}
                  onChange={(event) => setTreatmentNote(event.currentTarget.value)}
                />
              </div>
            ) : capabilities.dividends.create.status === "disabled" &&
              capabilities.dividends.create.reason === "insufficient-permission" ? (
              <p className="text-body">{t("transactions.insufficientPermissionHelp")}</p>
            ) : (
              <div className="grid gap-3">
                <p className="text-body">{t("transactions.dividendProfileRequired")}</p>
                <ButtonLink href={`/app/companies/${companyId}/settings`} size="sm">
                  {t("transactions.openCompanySettings")}
                </ButtonLink>
              </div>
            ))}
          {reviewingOwnerDrawings && (
            <div className="grid gap-4">
              <p className="text-body text-muted-foreground">
                {t("transactions.ownerDrawingsHelp")}
              </p>
              <TextField
                id={`${id}-note`}
                label={t("transactions.noteOptional")}
                placeholder={t("transactions.notePlaceholder")}
                maxLength={MAX_TREATMENT_NOTE_LENGTH}
                value={treatmentNote}
                onChange={(event) => setTreatmentNote(event.currentTarget.value)}
              />
            </div>
          )}
          {reviewingTaxPayment && (
            <div className="grid gap-4">
              <p className="text-body text-muted-foreground">{t("transactions.taxPaymentHelp")}</p>
              <TextField
                id={`${id}-note`}
                label={t("transactions.noteOptional")}
                placeholder={t("transactions.notePlaceholder")}
                maxLength={MAX_TREATMENT_NOTE_LENGTH}
                value={treatmentNote}
                onChange={(event) => setTreatmentNote(event.currentTarget.value)}
              />
            </div>
          )}
          {canApprove &&
            !reviewingRepayment &&
            !reviewingDividend &&
            !reviewingOwnerDrawings &&
            !reviewingTaxPayment && (
              <div className="grid gap-2">
                <ExpenseReviewFields
                  categories={categories}
                  category={category}
                  onCategoryChange={setCategory}
                  suggestionHint={
                    !matchedRule && suggestedCategory && category === suggestedCategory.categoryId
                      ? t("transactions.suggestedFromHistory", {
                          count: suggestedCategory.matchCount,
                        })
                      : undefined
                  }
                  description={expenseDescription}
                  onDescriptionChange={setExpenseDescription}
                  vatRates={vatRates}
                  vatRateId={vatRateId}
                  onVatRateChange={setVatRateId}
                  amount={expense}
                />
                {vatUnavailableBeforeRegistration &&
                company.vatSettings?.effectiveFrom &&
                !matchedRule?.vatSkippedForDate ? (
                  <p className="text-caption text-muted-foreground">
                    {t("transactions.vatUnavailableBeforeRegistration", {
                      date: formatDate(company.vatSettings.effectiveFrom),
                    })}
                  </p>
                ) : null}
                {matchedRule ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-subtle/40 px-3 py-2">
                    <div className="grid gap-0.5 text-caption text-muted-foreground">
                      <span>
                        {t("transactions.bankRuleSuggestedHint", { name: matchedRule.rule.name })}
                      </span>
                      {matchedRule.vatSkippedForDate ? (
                        <span>
                          {company.vatSettings?.registered
                            ? t("transactions.bankRuleVatSkippedNote")
                            : t("transactions.bankRuleVatSkippedNotRegistered")}
                        </span>
                      ) : null}
                    </div>
                    {onEditRule ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => onEditRule(matchedRule.rule)}
                      >
                        {t("transactions.bankRuleEditAction")}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {((receiptHints.vatRateId && vatRateId === receiptHints.vatRateId) ||
                  (!matchedRule?.rule.expenseDescription &&
                    receiptHints.description &&
                    expenseDescription === receiptHints.description)) && (
                  <p className="text-caption text-muted-foreground">
                    {t("transactions.receiptPrefilledHint")}
                  </p>
                )}
              </div>
            )}
          {row.expenseCategory ? (
            <div className="grid gap-2.5">
              <SummaryList
                items={[
                  {
                    label: t("transactions.approvedCategory"),
                    value: row.expenseCategoryName ?? t("transactions.categoryUnavailable"),
                  },
                  ...(row.expenseDescription
                    ? [
                        {
                          label: t("transactions.expenseDescription"),
                          value: row.expenseDescription,
                        },
                      ]
                    : []),
                  ...(row.bankRuleName
                    ? [
                        {
                          label: t("transactions.bankRuleApprovedAttribution"),
                          value: row.autoApproved
                            ? t("transactions.bankRuleAutoApprovedValue", {
                                name: row.bankRuleName,
                              })
                            : t("transactions.bankRuleAppliedValue", {
                                name: row.bankRuleName,
                              }),
                        },
                      ]
                    : []),
                ]}
              />
              {!row.bankRuleId &&
              !row.bankRuleName &&
              onCreateRuleFromExpense &&
              !changingCategory ? (
                <div>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      onCreateRuleFromExpense({
                        matchValue:
                          suggestRuleMatchValue(row.description) || row.description.trim(),
                        categoryId: row.expenseCategory ?? undefined,
                        expenseDescription: row.expenseDescription ?? null,
                      })
                    }
                  >
                    {t("transactions.bankRuleCreateFromApproved")}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {changingCategory && (
            <CategoryChangeFields
              categories={categories.filter((item) => item.id !== row.expenseCategory)}
              category={category}
              onChange={setCategory}
            />
          )}
          {!!row.expenseCategoryHistory?.length && (
            <section className="grid gap-2">
              <h3 className="text-body font-medium">{t("transactions.categoryHistory")}</h3>
              <ul className="divide-y divide-border">
                {row.expenseCategoryHistory.map((change) => (
                  <li key={change.revision} className="grid gap-1 py-2 text-caption">
                    <span>
                      {t("transactions.categoryChangeFromTo", {
                        from: change.fromCategoryName,
                        to: change.toCategoryName,
                      })}
                    </span>
                    <span className="text-muted-foreground">
                      {t("transactions.categoryChangedBy", {
                        date: formatDate(change.changedAt.slice(0, 10)),
                        name: change.changedByName,
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <ReversalHistorySection history={row.reversalHistory} />
          <ImportedStatementEvidence row={row} />
          <TransactionReceipts
            companyId={companyId}
            companyName={companyName}
            row={row}
            receipts={receipts}
            suggestions={receiptSuggestions}
          />
          {row.exchange && (
            <section className="grid gap-2 border-t border-border pt-4">
              <h3 className="text-body font-medium">{t("transactions.otherSideOfThisExchange")}</h3>
              {row.exchange.status === "paired" ? (
                <p className="text-body">
                  {row.exchange.counterpart.account} ·{" "}
                  <MoneyAmount value={deserializeMoney(row.exchange.counterpart.amount)} />
                </p>
              ) : (
                <p className="text-body text-muted-foreground">
                  {t("transactions.exchangeCounterpartUnconfirmed")}
                </p>
              )}
            </section>
          )}
          <p className="text-caption text-muted-foreground">
            {statementSourceAttribution(row.provider)}
          </p>
        </div>
      </DetailPanel>
      {canWriteBooks && !locked && categoryChangeReview && (
        <CategoryChangeDialog
          companyId={companyId}
          companyName={companyName}
          rows={[row]}
          category={categoryChangeReview}
          onClose={() => setCategoryChangeReview(null)}
          onChanged={onClose}
          onStale={() => {
            setCategoryChangeReview(null);
            setChangingCategory(false);
          }}
        />
      )}
      {canWriteBooks && !locked && repaymentConfirmation && reviewingRepayment && (
        <DirectorLoanRepaymentDialog
          companyId={companyId}
          companyName={companyName}
          row={row}
          onClose={() => setRepaymentConfirmation(false)}
          onRecorded={() => {
            setLocalRepayment(true);
            setRepaymentConfirmation(false);
            router.refresh();
            onCompleted?.();
          }}
          onStale={() => {
            setRepaymentConfirmation(false);
            router.refresh();
          }}
        />
      )}
      {canWriteBooks && !locked && treatmentConfirmation ? (
        <BankTreatmentDialog
          companyId={companyId}
          companyName={companyName}
          row={row}
          kind={treatmentConfirmation}
          note={treatmentNote}
          onClose={() => setTreatmentConfirmation(null)}
          onRecorded={() => {
            setTreatmentConfirmation(null);
            router.refresh();
            if (onCompleted) onCompleted();
            else onClose();
          }}
          onStale={() => {
            setTreatmentConfirmation(null);
            router.refresh();
          }}
        />
      ) : null}
      {canWriteBooks && !locked && reverseTarget ? (
        <ReverseClassificationDialog
          companyId={companyId}
          companyName={companyName}
          target={reverseTarget}
          stale={!sameReverseTarget(reverseTarget, liveReverseTarget)}
          onClose={() => setReverseTarget(null)}
          onReversed={() => {
            setReverseTarget(null);
            setLocalRepayment(false);
            router.refresh();
            onClose();
          }}
        />
      ) : null}
      {canWriteBooks && !locked && confirmationCategory && canApprove && expense ? (
        <ImportedExpenseDialog
          companyId={companyId}
          companyName={companyName}
          row={row}
          category={confirmationCategory}
          expenseDescription={expenseDescription.trim()}
          amount={expense}
          vatRate={selectedVatRate}
          canSaveAsRule={!matchedRule}
          onClose={() => setConfirmationCategory(null)}
          onApproved={(outcome) => {
            setConfirmationCategory(null);
            const hasRuleNotice = Boolean(outcome?.ruleSaved || outcome?.ruleError);
            if (outcome?.ruleSaved) {
              onNotice?.({ tone: "success", message: t("transactions.bankRuleCreated") });
            } else if (outcome?.ruleError) {
              onNotice?.({
                tone: "warning",
                message: t("transactions.bankRuleSaveAfterExpenseFailed", {
                  error: outcome.ruleError,
                }),
              });
            }
            router.refresh();
            if (onCompleted) onCompleted({ preserveNotice: hasRuleNotice });
            else onClose();
          }}
        />
      ) : null}
    </>
  );
}
