"use client";

import { deserializeMoney } from "@ambial/core/money";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { MoneyAmount } from "@/components/money/money-amount";
import {
  Badge,
  Button,
  ButtonLink,
  DetailPanel,
  DetailSection,
  Feedback,
  NativeSelect,
  SearchField,
  SummaryList,
} from "@/components/ui";
import { uploadReceipt } from "@/features/documents/receipt-client";
import { useOptionalShell } from "@/features/shell/shell-context";
import { t } from "@/i18n";
import { hasCompanyPermission } from "@/lib/company-capabilities";
import { formatDate } from "@/lib/format";
import { isDateLocked } from "@/lib/period-locks";
import type { PersonalExpense } from "@/lib/personal-expenses";
import type { Receipt } from "@/lib/receipts";
import { ReverseExpenseDialog } from "./reverse-expense-dialog";
import { PersonalReceiptDialog } from "./personal-receipt-dialog";

export function PersonalExpenseDetail({
  expense,
  receipts,
  companyId,
  onClose,
}: {
  expense: PersonalExpense;
  receipts: Receipt[];
  companyId: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const shell = useOptionalShell();
  const canWriteBooks = shell
    ? hasCompanyPermission(shell.capabilities.role, "bookkeeping.write")
    : true;
  const lockDate = shell?.company.lockDate ?? null;
  const locked = isDateLocked(expense.date, lockDate);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [reversing, setReversing] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const [receiptId, setReceiptId] = useState("");
  const [candidate, setCandidate] = useState<{ receipt: Receipt; mode: "link" | "unlink" } | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const linked = receipts.filter((receipt) => receipt.personalExpenseId === expense.id);
  const available = receipts.filter(
    (receipt) =>
      !receipt.transactionId &&
      !receipt.personalExpenseId &&
      receipt.fileName.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const selected = available.find((receipt) => receipt.id === receiptId);

  async function upload(file: File) {
    setPending(true);
    setError("");
    setNotice("");
    try {
      const receipt = await uploadReceipt(companyId, file);
      if (receipt.transactionId || receipt.personalExpenseId) setError(t("personal.alreadyLinked"));
      else setCandidate({ receipt, mode: "link" });
      router.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("personal.uploadFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <DetailPanel
        title={expense.supplier}
        eyebrow={t("personal.recorded")}
        onClose={onClose}
        closeLabel={t("personal.close")}
        className="lg:max-h-[calc(100dvh-32px)]"
        meta={
          <Badge tone={expense.reversal ? "neutral" : "success"}>
            {t(expense.reversal ? "personal.reversed" : "personal.recorded")}
          </Badge>
        }
        footer={
          !canWriteBooks || expense.reversal || locked ? undefined : (
            <Button size="sm" onClick={() => setReversing(true)}>
              {t("personal.reverse")}
            </Button>
          )
        }
      >
        {locked && lockDate ? (
          <Feedback
            tone="info"
            title={t("company.lockDateBannerTitle", { date: formatDate(lockDate) })}
            className="mb-4"
          >
            <p className="mb-2">{t("company.lockDateBannerPersonalBody")}</p>
            <ButtonLink href={`/app/companies/${companyId}/settings#lock-date`} size="sm">
              {t("company.lockDateManageAction")}
            </ButtonLink>
          </Feedback>
        ) : null}
        <DetailSection title={t("personal.recorded")}>
          <SummaryList
            items={[
              { label: t("personal.date"), value: formatDate(expense.date) },
              {
                label: t("personal.amount"),
                value: <MoneyAmount value={deserializeMoney(expense.amount)} />,
              },
              { label: t("personal.category"), value: expense.categoryName },
              { label: t("personal.purpose"), value: expense.purpose },
              { label: t("personal.paidBy"), value: expense.paidByName },
            ]}
          />
        </DetailSection>
        {expense.reversal ? (
          <DetailSection title={t("personal.reversalDetails")}>
            <SummaryList
              items={[
                { label: t("personal.reversedBy"), value: expense.reversal.reversedByName },
                {
                  label: t("personal.reversalDate"),
                  value: formatDate(expense.reversal.reversedAt),
                },
                { label: t("personal.reversalReason"), value: expense.reversal.reason },
              ]}
            />
          </DetailSection>
        ) : (
          <DetailSection title={t("personal.attachmentHeading")}>
            {notice && <Feedback tone="success" title={notice} />}
            {error && <Feedback tone="danger" title={error} />}
            {linked.length ? (
              <ul className="m-0 grid list-none gap-2 p-0">
                {linked.map((receipt) => (
                  <li key={receipt.id} className="flex flex-wrap items-center gap-2">
                    <ButtonLink
                      size="sm"
                      href={`/app/companies/${companyId}/documents?document=${receipt.id}`}
                    >
                      {receipt.fileName}
                    </ButtonLink>
                    {canWriteBooks ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-label={t("personal.unlinkFile", { fileName: receipt.fileName })}
                        onClick={() => setCandidate({ receipt, mode: "unlink" })}
                      >
                        {t("documents.unlinkReceipt")}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-caption text-muted-foreground">{t("personal.noReceipt")}</p>
            )}
            {canWriteBooks ? (
              <>
                <input
                  ref={input}
                  type="file"
                  className="sr-only"
                  aria-label={t("personal.upload")}
                  accept="application/pdf,image/jpeg,image/png"
                  disabled={pending}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) void upload(file);
                  }}
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    loading={pending}
                    disabled={pending}
                    onClick={() => input.current?.click()}
                  >
                    {t("personal.upload")}
                  </Button>
                  <Button size="sm" disabled={pending} onClick={() => setChoosing(!choosing)}>
                    {t("personal.chooseDocument")}
                  </Button>
                </div>
                {choosing && (
                  <div className="grid gap-3">
                    <SearchField
                      label={t("personal.searchReceipts")}
                      placeholder={t("personal.searchPlaceholder")}
                      value={query}
                      onChange={(event) => {
                        setQuery(event.currentTarget.value);
                        setReceiptId("");
                      }}
                    />
                    <label htmlFor={id} className="text-caption font-medium">
                      {t("personal.unmatchedReceipt")}
                    </label>
                    <NativeSelect
                      id={id}
                      value={receiptId}
                      onChange={(event) => setReceiptId(event.currentTarget.value)}
                    >
                      <option value="">{t("personal.chooseReceipt")}</option>
                      {available.map((receipt) => (
                        <option key={receipt.id} value={receipt.id}>
                          {receipt.fileName}
                        </option>
                      ))}
                    </NativeSelect>
                    {!available.length && (
                      <p className="text-caption text-muted-foreground">
                        {t("personal.noneAvailable")}
                      </p>
                    )}
                    <Button
                      size="sm"
                      disabled={!selected}
                      onClick={() => {
                        if (selected) setCandidate({ receipt: selected, mode: "link" });
                      }}
                    >
                      {t("personal.reviewLink")}
                    </Button>
                  </div>
                )}
              </>
            ) : null}
          </DetailSection>
        )}
      </DetailPanel>
      {canWriteBooks && !locked && reversing && !expense.reversal && (
        <ReverseExpenseDialog
          expense={expense}
          onClose={() => setReversing(false)}
          onReversed={() => {
            setReversing(false);
            router.refresh();
          }}
        />
      )}
      {canWriteBooks && candidate && !expense.reversal && (
        <PersonalReceiptDialog
          companyId={companyId}
          expense={expense}
          receipt={candidate.receipt}
          mode={candidate.mode}
          onClose={() => setCandidate(null)}
          onSaved={() => {
            setCandidate(null);
            setChoosing(false);
            setReceiptId("");
            setNotice(
              t(candidate.mode === "link" ? "personal.linked" : "documents.receiptUnlinked"),
            );
            router.refresh();
          }}
        />
      )}
    </>
  );
}
