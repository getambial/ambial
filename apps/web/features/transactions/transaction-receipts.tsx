"use client";

import { t } from "@/i18n";

import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import {
  Button,
  ButtonLink,
  DetailSection,
  Feedback,
  NativeSelect,
  SearchField,
} from "@/components/ui";
import { uploadReceipt } from "@/features/documents/receipt-client";
import { ReceiptLinkDialog } from "@/features/documents/receipt-link-dialog";
import type { Receipt } from "@/lib/receipts";
import type { ImportedStatementRow } from "@/lib/statement-import";
import { formatDate } from "@/lib/format";

export function TransactionReceipts({
  companyId,
  companyName,
  row,
  receipts,
}: {
  companyId: string;
  companyName: string;
  row: ImportedStatementRow;
  receipts: Receipt[];
}) {
  const router = useRouter();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const [receiptId, setReceiptId] = useState("");
  const [confirmation, setConfirmation] = useState<{ receipt: Receipt; unlink: boolean } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = receipts;
  const linked = current.filter((item) => item.transactionId === row.id);
  const available = current.filter(
    (item) =>
      item.transactionId === null &&
      !item.personalExpenseId &&
      item.fileName.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const selected = available.find((item) => item.id === receiptId);

  async function upload(file: File) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const receipt = await uploadReceipt(companyId, file);
      if (receipt.transactionId === null && !receipt.personalExpenseId)
        setConfirmation({ receipt, unlink: false });
      else setError(t("transactions.receiptAlreadyLinked"));
      router.refresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : t("transactions.receiptUploadFailed"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <DetailSection title={t("transactions.receipts")}>
        {notice && <Feedback tone="success" title={notice} />}
        {error && !confirmation && <Feedback tone="danger" title={error} />}
        {linked.length ? (
          <ul className="m-0 grid list-none gap-3 p-0">
            {linked.map((receipt) => (
              <li key={receipt.id} className="grid gap-2">
                <p className="text-body break-words">{receipt.fileName}</p>
                <div className="flex flex-wrap gap-2">
                  <ButtonLink
                    size="sm"
                    href={`/app/companies/${companyId}/documents?document=${receipt.id}`}
                  >
                    {t("transactions.openReceipt")}
                  </ButtonLink>
                  <Button
                    size="sm"
                    onClick={() => {
                      setError("");
                      setConfirmation({ receipt, unlink: true });
                    }}
                  >
                    {t("transactions.unlinkReceipt")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-caption text-muted-foreground">
            {t("transactions.noReceiptAttached")}
          </p>
        )}
        <input
          ref={input}
          type="file"
          accept="application/pdf,image/jpeg,image/png"
          aria-label={t("transactions.uploadReceipt")}
          className="sr-only"
          disabled={busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void upload(file);
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            loading={busy && !confirmation}
            disabled={busy}
            onClick={() => input.current?.click()}
          >
            {t("transactions.uploadReceipt")}
          </Button>
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              setChoosing(!choosing);
              setError("");
            }}
          >
            {t("transactions.chooseFromDocuments")}
          </Button>
        </div>
        {choosing && (
          <div className="grid gap-3">
            <SearchField
              label={t("transactions.searchReceipts")}
              placeholder={t("transactions.searchFileName")}
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setReceiptId("");
              }}
            />
            <label htmlFor={id} className="text-caption font-medium">
              {t("transactions.unmatchedReceipt")}
            </label>
            <NativeSelect
              id={id}
              value={receiptId}
              onChange={(event) => setReceiptId(event.currentTarget.value)}
            >
              <option value="">{t("transactions.chooseAReceipt")}</option>
              {available.map((receipt) => (
                <option key={receipt.id} value={receipt.id}>
                  {receipt.fileName} · {formatDate(receipt.uploadedAt)}
                </option>
              ))}
            </NativeSelect>
            {!available.length && (
              <p className="text-caption text-muted-foreground">
                {t("transactions.noUnmatchedReceiptsFound")}
              </p>
            )}
            <Button
              size="sm"
              disabled={!selected}
              onClick={() => {
                if (selected) {
                  setError("");
                  setConfirmation({ receipt: selected, unlink: false });
                }
              }}
            >
              {t("transactions.reviewReceiptLink")}
            </Button>
          </div>
        )}
      </DetailSection>
      {confirmation && (
        <ReceiptLinkDialog
          receipt={confirmation.receipt}
          companyId={companyId}
          companyName={companyName}
          transactions={[row]}
          transaction={row}
          unlink={confirmation.unlink}
          onClose={() => setConfirmation(null)}
          onChanged={() => {
            setNotice(
              confirmation.unlink
                ? t("transactions.receiptUnlinked")
                : t("transactions.receiptLinked"),
            );
            setConfirmation(null);
            setChoosing(false);
            setReceiptId("");
            router.refresh();
          }}
        />
      )}
    </>
  );
}
