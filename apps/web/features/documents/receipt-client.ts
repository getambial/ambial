import { t } from "@/i18n";
import { RECEIPT_MAX_BYTES, type Receipt } from "@/lib/receipts";

function receiptsPath(companyId: string) {
  return `/app/companies/${encodeURIComponent(companyId)}/documents/files`;
}

export function receiptFileUrl(companyId: string, receiptId: string) {
  return `${receiptsPath(companyId)}/${encodeURIComponent(receiptId)}`;
}

async function ensureSuccess(response: Response) {
  if (response.ok) return;
  const failure = await response.json().catch(() => null);
  throw new Error(
    typeof failure?.error === "string" ? failure.error : t("documents.theRequestFailedTryAgain"),
  );
}

export async function uploadReceipt(companyId: string, file: File): Promise<Receipt> {
  if (file.size > RECEIPT_MAX_BYTES) throw new Error(t("documents.chooseAFileUpTo5Mb"));
  const response = await fetch(receiptsPath(companyId), {
    method: "POST",
    headers: {
      "X-Receipt-Name": encodeURIComponent(file.name),
      "Content-Type": file.type || "application/octet-stream",
    },
    body: file,
  });
  await ensureSuccess(response);
  return response.json();
}

export async function setReceiptLink(
  companyId: string,
  receiptId: string,
  expectedTransactionId: string | null,
  transactionId: string | null,
): Promise<void> {
  const response = await fetch(receiptFileUrl(companyId, receiptId), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedTransactionId, transactionId }),
  });
  await ensureSuccess(response);
}
