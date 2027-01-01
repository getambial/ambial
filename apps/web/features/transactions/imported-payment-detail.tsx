"use client";

import { t } from "@/i18n";
import { rich } from "@/i18n/rich";

import { deserializeMoney } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  listPaymentCandidatesAction,
  listStripePayoutCandidatesAction,
} from "@/app/app/companies/[companyId]/transactions/actions";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  DetailPanel,
  DetailSection,
  Feedback,
  NativeSelect,
  SummaryList,
  TextField,
} from "@/components/ui";
import { useShell } from "@/features/shell/shell-context";
import { hasCompanyPermission, isActionAllowed, isActionVisible } from "@/lib/company-capabilities";
import type { ExpenseCategoryChoice } from "@/lib/expenses";
import { formatDate } from "@/lib/format";
import { defaultCounterpartyForActor, eligibleDirectorLoanParties } from "@/lib/parties";
import { statementSourceAttribution } from "@/lib/provider-label";
import { isDateLocked } from "@/lib/period-locks";
import type { PaymentCandidate } from "@/lib/payments";
import type { TransactionReceiptSuggestion } from "@/lib/receipt-matching";
import type { Receipt } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";
import type { StripePayoutCandidate } from "@/lib/stripe-payouts";
import { MAX_TREATMENT_NOTE_LENGTH } from "@/lib/treatments";
import {
  BankTreatmentDialog,
  ReversalHistorySection,
  ReverseClassificationDialog,
  type ReverseClassificationTarget,
  sameReverseTarget,
  treatmentLabel,
} from "./bank-treatment-dialog";
import { DirectorLoanDialog } from "./director-loan-dialog";
import { ExpenseReviewFields } from "./expense-review-fields";
import { ImportedStatementEvidence } from "./imported-statement-evidence";
import { PaymentMatchDialog } from "./payment-match-dialog";
import { StripePayoutMatchDialog } from "./stripe-payout-dialog";
import { TransactionReceipts } from "./transaction-receipts";

type CandidatesState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: PaymentCandidate[] };

type StripeCandidatesState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: StripePayoutCandidate[] };

export function ImportedPaymentDetail({
  companyId,
  companyName,
  row,
  categories = [],
  onClose,
  onCompleted,
  receipts = [],
  receiptSuggestions,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  categories?: ExpenseCategoryChoice[];
  onClose: () => void;
  onCompleted?: () => void;
  receipts?: Receipt[];
  receiptSuggestions?: TransactionReceiptSuggestion[];
}) {
  const router = useRouter();
  const id = useId();
  const { company, capabilities, parties, currentUserId } = useShell();
  const directorParties = eligibleDirectorLoanParties(parties);
  const defaultDirector = defaultCounterpartyForActor(parties, currentUserId);
  const personalFundsLabel =
    directorParties.length === 0 ||
    (directorParties.length === 1 &&
      Boolean(defaultDirector && currentUserId && defaultDirector.linkedUserId === currentUserId))
      ? t("transactions.myPersonalFunds")
      : t("transactions.directorPersonalFunds");
  const isActorLinkedSoleDirector =
    directorParties.length === 0 ||
    (directorParties.length === 1 &&
      Boolean(defaultDirector && currentUserId && defaultDirector.linkedUserId === currentUserId));
  const defaultSource = row.type === "CARD_REFUND" || row.type === "REFUND" ? "expense-refund" : "";
  const [source, setSource] = useState(defaultSource);
  const canWriteBooks = hasCompanyPermission(capabilities.role, "bookkeeping.write");
  const canRecordLoan = isActionAllowed(capabilities.directorLoans.create);
  const showPersonalFundsOption = isActionVisible(capabilities.directorLoans.create);
  const canRecordOwnerCapital = isActionAllowed(capabilities.ownerEquity.create);
  const [state, setState] = useState<CandidatesState>({ status: "loading" });
  const [invoiceId, setInvoiceId] = useState("");
  const [refundCategoryId, setRefundCategoryId] = useState("");
  const [note, setNote] = useState("");
  const [treatmentConfirmation, setTreatmentConfirmation] = useState<
    "expense-refund" | "other-income" | "owner-capital" | null
  >(null);
  const [reverseTarget, setReverseTarget] = useState<ReverseClassificationTarget | null>(null);
  const [confirmation, setConfirmation] = useState<PaymentCandidate | null>(null);
  const [localMatch, setMatched] = useState<ImportedStatementRow["matchedInvoice"]>(null);
  const matched = row.matchedInvoice ?? localMatch;
  const [loanConfirmation, setLoanConfirmation] = useState(false);
  const [localLoan, setLocalLoan] = useState(false);
  const directorLoan = row.directorLoan || localLoan;
  const matchedStripe = row.matchedStripePayout ?? null;
  const activeTreatment = row.treatment ?? null;
  const needsTreatment = !matched && !directorLoan && !activeTreatment && !matchedStripe;
  const canRefund = Boolean(canWriteBooks && row.eligibleTreatments?.includes("expense-refund"));
  const canOtherIncome = Boolean(canWriteBooks && row.eligibleTreatments?.includes("other-income"));
  const canOwnerCapital = Boolean(
    canRecordOwnerCapital && row.eligibleTreatments?.includes("owner-capital"),
  );
  const canStripePayout = Boolean(canWriteBooks && (row.paymentEligible || canOtherIncome));
  const liveReverseTarget: ReverseClassificationTarget | null = matchedStripe
    ? {
        transactionId: row.id,
        evidenceHash: row.evidenceHash,
        completedDate: row.completedDate,
        description: row.description,
        row,
        mode: { kind: "stripe-payout", matchId: matchedStripe.matchId },
      }
    : matched?.matchId
      ? {
          transactionId: row.id,
          evidenceHash: row.evidenceHash,
          completedDate: row.completedDate,
          description: row.description,
          row,
          mode: { kind: "invoice-payment", matchId: matched.matchId },
        }
      : directorLoan && row.directorLoanId
        ? {
            transactionId: row.id,
            evidenceHash: row.evidenceHash,
            completedDate: row.completedDate,
            description: row.description,
            row,
            mode: { kind: "director-loan", recordId: row.directorLoanId },
          }
        : activeTreatment
          ? {
              transactionId: row.id,
              evidenceHash: row.evidenceHash,
              completedDate: row.completedDate,
              description: row.description,
              row,
              mode: { kind: "treatment", treatmentId: activeTreatment.id },
            }
          : null;
  const selectedRefundCategory = categories.find((item) => item.id === refundCategoryId);
  const [stripeState, setStripeState] = useState<StripeCandidatesState>({ status: "loading" });
  const [stripeBatchId, setStripeBatchId] = useState("");
  const [stripeConfirmation, setStripeConfirmation] = useState<StripePayoutCandidate | null>(null);
  const stripeReqId = useRef(0);
  const [stale, setStale] = useState(false);
  const requestId = useRef(0);
  const reloadStripe = useCallback(async () => {
    const request = ++stripeReqId.current;
    setStripeBatchId("");
    setStripeState({ status: "loading" });
    try {
      const result = await listStripePayoutCandidatesAction(companyId, row.id);
      if (request !== stripeReqId.current) return;
      if ("error" in result) setStripeState({ status: "error", message: result.error });
      else {
        setStripeState({ status: "ready", items: result.data });
        const suggested = result.data.filter((item) => item.referenceMatch);
        setStripeBatchId(
          suggested.length === 1
            ? (suggested[0]?.batchId ?? "")
            : result.data.length === 1
              ? (result.data[0]?.batchId ?? "")
              : "",
        );
      }
    } catch {
      if (request === stripeReqId.current) {
        setStripeState({ status: "error", message: t("transactions.stripePayoutsLoadFailed") });
      }
    }
  }, [companyId, row.id]);
  const reload = useCallback(async () => {
    const request = ++requestId.current;
    setInvoiceId("");
    setState({ status: "loading" });
    try {
      const result = await listPaymentCandidatesAction(companyId, row.id);
      if (request !== requestId.current) return;
      if ("error" in result) setState({ status: "error", message: result.error });
      else {
        setState({ status: "ready", items: result.data });
        const suggested = result.data.filter((candidate) => candidate.referenceMatch);
        setInvoiceId(
          suggested.length === 1
            ? (suggested[0]?.invoiceId ?? "")
            : result.data.length === 1
              ? (result.data[0]?.invoiceId ?? "")
              : "",
        );
      }
    } catch {
      if (request === requestId.current)
        setState({
          status: "error",
          message: t("transactions.invoicesLoadFailed"),
        });
    }
  }, [companyId, row.id]);

  useEffect(() => {
    if (matched || directorLoan || matchedStripe || source !== "customer") return;
    void reload();
    return () => {
      requestId.current += 1;
    };
  }, [matched, directorLoan, matchedStripe, source, reload]);

  useEffect(() => {
    if (!needsTreatment || source !== "stripe-payout") return;
    void reloadStripe();
    return () => {
      stripeReqId.current += 1;
    };
  }, [needsTreatment, source, reloadStripe]);

  const selectedStripe =
    stripeState.status === "ready"
      ? stripeState.items.find((item) => item.batchId === stripeBatchId)
      : undefined;

  const lockDate = company.lockDate ?? null;
  const locked = isDateLocked(row.completedDate, lockDate);
  const selected =
    state.status === "ready"
      ? state.items.find((candidate) => candidate.invoiceId === invoiceId)
      : undefined;
  const invoiceHref = (invoice: { id: string }) =>
    `/app/companies/${companyId}/invoices?invoice=${encodeURIComponent(invoice.id)}`;

  return (
    <>
      <DetailPanel
        title={row.description}
        eyebrow={t("transactions.incomingPayment")}
        onClose={onClose}
        className="lg:max-h-[calc(100dvh-32px)]"
        meta={
          <div className="flex flex-wrap items-center gap-2">
            {formatDate(row.completedDate)}
            <Badge
              tone={
                matched || directorLoan || activeTreatment || matchedStripe ? "success" : "warning"
              }
            >
              {directorLoan
                ? t("transactions.directorsLoan")
                : matched
                  ? t("transactions.matched")
                  : matchedStripe
                    ? t("transactions.stripePayout")
                    : activeTreatment
                      ? treatmentLabel(activeTreatment.kind)
                      : source === "customer"
                        ? t("transactions.unmatched")
                        : t("transactions.unclassified")}
            </Badge>
          </div>
        }
        footer={
          locked || !canWriteBooks ? undefined : liveReverseTarget ? (
            <Button variant="ghost" size="sm" onClick={() => setReverseTarget(liveReverseTarget)}>
              {t("transactions.reverseClassification")}
            </Button>
          ) : needsTreatment && source === "personal" && canRecordLoan ? (
            <Button variant="primary" onClick={() => setLoanConfirmation(true)}>
              {t("transactions.reviewLoan")}
            </Button>
          ) : needsTreatment && source === "customer" && selected ? (
            <Button variant="primary" onClick={() => setConfirmation(selected)}>
              {t("transactions.reviewMatch")}
            </Button>
          ) : needsTreatment && source === "stripe-payout" && selectedStripe ? (
            <Button variant="primary" onClick={() => setStripeConfirmation(selectedStripe)}>
              {t("transactions.reviewStripePayout")}
            </Button>
          ) : needsTreatment && source === "expense-refund" && canRefund ? (
            <Button
              variant="primary"
              disabled={!selectedRefundCategory}
              onClick={() => setTreatmentConfirmation("expense-refund")}
            >
              {t("transactions.reviewExpenseRefund")}
            </Button>
          ) : needsTreatment && source === "other-income" && canOtherIncome ? (
            <Button variant="primary" onClick={() => setTreatmentConfirmation("other-income")}>
              {t("transactions.reviewOtherIncome")}
            </Button>
          ) : needsTreatment && source === "owner-capital" && canOwnerCapital ? (
            <Button variant="primary" onClick={() => setTreatmentConfirmation("owner-capital")}>
              {t("transactions.reviewOwnerCapital")}
            </Button>
          ) : undefined
        }
      >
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
        {!locked && canWriteBooks && needsTreatment && (
          <div className="grid gap-2">
            <label htmlFor={`${id}-source`} className="text-body font-medium">
              {t("transactions.whereDidThisMoneyComeFrom")}
            </label>
            <NativeSelect
              id={`${id}-source`}
              value={source}
              onChange={(event) => setSource(event.currentTarget.value)}
            >
              <option value="">{t("transactions.chooseASource")}</option>
              {row.paymentEligible && (
                <>
                  <option value="customer">{t("transactions.aCustomer")}</option>
                  {showPersonalFundsOption && (
                    <option value="personal">{personalFundsLabel}</option>
                  )}
                </>
              )}
              {canOwnerCapital && (
                <option value="owner-capital">{t("transactions.ownerCapitalOption")}</option>
              )}
              {canStripePayout && (
                <option value="stripe-payout">{t("transactions.aStripePayout")}</option>
              )}
              {canRefund && (
                <option value="expense-refund">{t("transactions.anExpenseRefund")}</option>
              )}
              {canOtherIncome && (
                <option value="other-income">{t("transactions.otherIncomeOption")}</option>
              )}
            </NativeSelect>
          </div>
        )}
        {matchedStripe ? (
          <DetailSection title={t("transactions.stripePayout")}>
            <Feedback tone="success" title={t("transactions.stripePayoutMatched")}>
              {matchedStripe.payoutId}
            </Feedback>
            <SummaryList
              items={[
                { label: t("transactions.date"), value: formatDate(matchedStripe.payoutDate) },
                {
                  label: t("transactions.stripePayoutGross"),
                  value: <MoneyAmount value={deserializeMoney(matchedStripe.grossSales)} />,
                },
                {
                  label: t("transactions.stripePayoutRefunds"),
                  value: <MoneyAmount value={deserializeMoney(matchedStripe.refunds)} />,
                },
                {
                  label: t("transactions.stripePayoutFees"),
                  value: <MoneyAmount value={deserializeMoney(matchedStripe.fees)} />,
                },
                {
                  label: t("transactions.stripePayoutNet"),
                  value: <MoneyAmount value={deserializeMoney(matchedStripe.net)} />,
                  emphasis: true,
                },
              ]}
            />
          </DetailSection>
        ) : activeTreatment ? (
          <DetailSection title={treatmentLabel(activeTreatment.kind)}>
            <Feedback tone="success" title={treatmentLabel(activeTreatment.kind)}>
              {t("transactions.classificationRecorded")}
            </Feedback>
            {(activeTreatment.categoryName || activeTreatment.note) && (
              <SummaryList
                items={[
                  ...(activeTreatment.categoryName
                    ? [{ label: t("transactions.category"), value: activeTreatment.categoryName }]
                    : []),
                  ...(activeTreatment.note
                    ? [{ label: t("transactions.noteOptional"), value: activeTreatment.note }]
                    : []),
                ]}
              />
            )}
          </DetailSection>
        ) : directorLoan ? (
          <DetailSection title={t("transactions.directorsLoan")}>
            <Feedback tone="success" title={t("transactions.directorsLoanRecorded")}>
              {rich("transactions.advanceRecorded", {
                amount: <MoneyAmount value={deserializeMoney(row.amount)} />,
                companyName,
              })}
            </Feedback>
          </DetailSection>
        ) : matched || (!locked && source === "customer") ? (
          <DetailSection title={t("transactions.invoicePayment")}>
            {matched ? (
              <Feedback tone="success" title={t("transactions.paymentMatched")}>
                <p>{t("transactions.invoicePaid", { number: matched.number })}</p>
                <ButtonLink href={invoiceHref(matched)} size="sm">
                  {t("transactions.viewInvoice", { number: matched.number })}
                </ButtonLink>
              </Feedback>
            ) : state.status === "loading" ? (
              <p role="status">{t("transactions.loadingMatchingInvoices")}</p>
            ) : state.status === "error" ? (
              <Feedback tone="danger" title={t("transactions.invoicesUnavailable")}>
                <p>{state.message}</p>
                <Button onClick={reload} size="sm">
                  {t("transactions.retryLoadingInvoices")}
                </Button>
              </Feedback>
            ) : (
              <>
                {stale && (
                  <Feedback tone="warning" title={t("transactions.reviewTheUpdatedInvoices")}>
                    {t("transactions.paymentMatchStale")}
                  </Feedback>
                )}
                {state.items.length === 0 ? (
                  <p>{t("transactions.noMatchingInvoices")}</p>
                ) : (
                  <>
                    <label htmlFor={id} className="text-body font-medium">
                      {t("transactions.invoice")}
                    </label>
                    <NativeSelect
                      id={id}
                      value={invoiceId}
                      onChange={(event) => setInvoiceId(event.currentTarget.value)}
                    >
                      <option value="">{t("transactions.chooseAnInvoice")}</option>
                      {state.items.map((candidate) => (
                        <option key={candidate.invoiceId} value={candidate.invoiceId}>
                          {candidate.number} · {candidate.customer}
                          {candidate.referenceMatch ? t("transactions.referenceMatchSuffix") : ""}
                        </option>
                      ))}
                    </NativeSelect>
                    {selected && (
                      <>
                        <SummaryList
                          items={[
                            { label: t("transactions.customer"), value: selected.customer },
                            {
                              label: t("transactions.invoiceAmount"),
                              value: <MoneyAmount value={deserializeMoney(selected.amount)} />,
                            },
                          ]}
                        />
                        {selected.referenceMatch && (
                          <p className="text-caption text-muted-foreground">
                            {t("transactions.referenceMatchHelp")}
                          </p>
                        )}
                        <ButtonLink href={invoiceHref({ id: selected.invoiceId })} size="sm">
                          {t("transactions.viewInvoice", { number: selected.number })}
                        </ButtonLink>
                      </>
                    )}
                  </>
                )}
              </>
            )}
          </DetailSection>
        ) : !locked && source === "personal" ? (
          <DetailSection title={personalFundsLabel}>
            {canRecordLoan ? (
              <p>
                {isActorLinkedSoleDirector
                  ? rich("transactions.recordPersonalFundsDetail", {
                      companyName,
                      amount: <MoneyAmount value={deserializeMoney(row.amount)} />,
                    })
                  : rich("transactions.recordDirectorFundsDetail", {
                      companyName,
                      amount: <MoneyAmount value={deserializeMoney(row.amount)} />,
                    })}
              </p>
            ) : capabilities.directorLoans.create.status === "disabled" &&
              capabilities.directorLoans.create.reason === "insufficient-permission" ? (
              <p>{t("transactions.insufficientPermissionHelp")}</p>
            ) : (
              <>
                <p>{t("transactions.personalFundsProfileRequired")}</p>
                <ButtonLink href={`/app/companies/${companyId}/settings`} size="sm">
                  {t("transactions.openCompanySettings")}
                </ButtonLink>
              </>
            )}
          </DetailSection>
        ) : !locked && source === "stripe-payout" && canStripePayout ? (
          <DetailSection title={t("transactions.stripePayout")}>
            {stripeState.status === "loading" ? (
              <p role="status">{t("transactions.loadingStripePayouts")}</p>
            ) : stripeState.status === "error" ? (
              <Feedback tone="danger" title={t("transactions.stripePayoutsUnavailable")}>
                <p>{stripeState.message}</p>
                <Button onClick={reloadStripe} size="sm">
                  {t("transactions.retryLoadingStripePayouts")}
                </Button>
              </Feedback>
            ) : stripeState.items.length === 0 ? (
              <div className="grid gap-3">
                <p>{t("transactions.noMatchingStripePayouts")}</p>
                <div>
                  <ButtonLink href={`/app/companies/${companyId}/bank-accounts/stripe`} size="sm">
                    {t("transactions.importStripePayoutsLink")}
                  </ButtonLink>
                </div>
              </div>
            ) : (
              <>
                <label htmlFor={`${id}-stripe`} className="text-body font-medium">
                  {t("transactions.stripePayout")}
                </label>
                <NativeSelect
                  id={`${id}-stripe`}
                  value={stripeBatchId}
                  onChange={(event) => setStripeBatchId(event.currentTarget.value)}
                >
                  <option value="">{t("transactions.chooseStripePayout")}</option>
                  {stripeState.items.map((item) => (
                    <option key={item.batchId} value={item.batchId}>
                      {item.payoutId} · {formatDate(item.payoutDate)}
                    </option>
                  ))}
                </NativeSelect>
                {selectedStripe && (
                  <SummaryList
                    items={[
                      {
                        label: t("transactions.stripePayoutGross"),
                        value: <MoneyAmount value={deserializeMoney(selectedStripe.grossSales)} />,
                      },
                      {
                        label: t("transactions.stripePayoutRefunds"),
                        value: <MoneyAmount value={deserializeMoney(selectedStripe.refunds)} />,
                      },
                      {
                        label: t("transactions.stripePayoutFees"),
                        value: <MoneyAmount value={deserializeMoney(selectedStripe.fees)} />,
                      },
                      {
                        label: t("transactions.stripePayoutNet"),
                        value: <MoneyAmount value={deserializeMoney(selectedStripe.net)} />,
                        emphasis: true,
                      },
                    ]}
                  />
                )}
              </>
            )}
          </DetailSection>
        ) : !locked && source === "expense-refund" && canRefund ? (
          <DetailSection title={t("transactions.expenseRefund")}>
            <p className="text-body text-muted-foreground">{t("transactions.expenseRefundHelp")}</p>
            <ExpenseReviewFields
              categories={categories}
              category={refundCategoryId}
              onCategoryChange={setRefundCategoryId}
              description={note}
              onDescriptionChange={setNote}
            />
          </DetailSection>
        ) : !locked && source === "other-income" && canOtherIncome ? (
          <DetailSection title={t("transactions.otherIncome")}>
            <p className="text-body text-muted-foreground">{t("transactions.otherIncomeHelp")}</p>
            <TextField
              id={`${id}-note`}
              label={t("transactions.noteOptional")}
              placeholder={t("transactions.notePlaceholder")}
              maxLength={MAX_TREATMENT_NOTE_LENGTH}
              value={note}
              onChange={(event) => setNote(event.currentTarget.value)}
            />
          </DetailSection>
        ) : !locked && source === "owner-capital" && canOwnerCapital ? (
          <DetailSection title={t("transactions.ownerCapital")}>
            <p className="text-body text-muted-foreground">{t("transactions.ownerCapitalHelp")}</p>
            <TextField
              id={`${id}-note`}
              label={t("transactions.noteOptional")}
              placeholder={t("transactions.notePlaceholder")}
              maxLength={MAX_TREATMENT_NOTE_LENGTH}
              value={note}
              onChange={(event) => setNote(event.currentTarget.value)}
            />
          </DetailSection>
        ) : null}
        <ReversalHistorySection history={row.reversalHistory} />
        <TransactionReceipts
          companyId={companyId}
          companyName={companyName}
          row={row}
          receipts={receipts}
          suggestions={receiptSuggestions}
        />
        <DetailSection title={t("transactions.originalStatementLine")}>
          <ImportedStatementEvidence row={row} />
          <p className="text-caption text-muted-foreground">
            {statementSourceAttribution(row.provider)}
          </p>
        </DetailSection>
      </DetailPanel>
      {canWriteBooks && !locked && confirmation && !matched && !directorLoan && (
        <PaymentMatchDialog
          companyId={companyId}
          companyName={companyName}
          row={row}
          invoice={confirmation}
          onClose={() => setConfirmation(null)}
          onStale={() => {
            setConfirmation(null);
            setStale(true);
            reload();
            router.refresh();
          }}
          onMatched={() => {
            setMatched({ id: confirmation.invoiceId, number: confirmation.number });
            setConfirmation(null);
            router.refresh();
            onCompleted?.();
          }}
        />
      )}
      {canWriteBooks && !locked && treatmentConfirmation ? (
        <BankTreatmentDialog
          companyId={companyId}
          companyName={companyName}
          row={row}
          kind={treatmentConfirmation}
          category={selectedRefundCategory}
          note={note}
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
      {canWriteBooks && !locked && stripeConfirmation ? (
        <StripePayoutMatchDialog
          companyId={companyId}
          companyName={companyName}
          row={row}
          candidate={stripeConfirmation}
          onClose={() => setStripeConfirmation(null)}
          onMatched={() => {
            setStripeConfirmation(null);
            router.refresh();
            if (onCompleted) onCompleted();
            else onClose();
          }}
          onStale={() => {
            setStripeConfirmation(null);
            void reloadStripe();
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
            setMatched(null);
            setLocalLoan(false);
            router.refresh();
            onClose();
          }}
        />
      ) : null}
      {canWriteBooks &&
        !locked &&
        loanConfirmation &&
        canRecordLoan &&
        !matched &&
        !directorLoan && (
          <DirectorLoanDialog
            companyId={companyId}
            companyName={companyName}
            row={row}
            onClose={() => setLoanConfirmation(false)}
            onRecorded={() => {
              setLocalLoan(true);
              setLoanConfirmation(false);
              router.refresh();
              onCompleted?.();
            }}
            onStale={() => {
              setLoanConfirmation(false);
              router.refresh();
            }}
          />
        )}
    </>
  );
}
