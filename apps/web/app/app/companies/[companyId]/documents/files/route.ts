import { t } from "@/i18n/server";
import { RECEIPT_MAX_BYTES } from "@/lib/receipts";
import { uploadReceipt } from "@/server/receipts";
import { receiptResponse, refreshReceiptPages } from "@/server/receipt-response";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ companyId: string }> },
) {
  const { companyId } = await params;
  return receiptResponse(async (userId) => {
    const encodedName = request.headers.get("x-receipt-name");
    if (!encodedName || !request.body)
      return Response.json({ error: t("server.receiptUploadRequired") }, { status: 400 });
    let name: string;
    try {
      name = decodeURIComponent(encodedName);
    } catch {
      return Response.json({ error: t("server.receiptFileNameRequired") }, { status: 400 });
    }
    const reader = request.body.getReader();
    const parts: ArrayBuffer[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > RECEIPT_MAX_BYTES) {
        await reader.cancel();
        return Response.json({ error: t("server.receiptUploadTooLarge") }, { status: 413 });
      }
      parts.push(new Uint8Array(value).buffer);
    }
    const file = new File(parts, name, { type: request.headers.get("content-type") ?? "" });
    const receipt = await uploadReceipt(userId, companyId, file);
    refreshReceiptPages(companyId);
    return Response.json(receipt, { status: 201 });
  });
}
