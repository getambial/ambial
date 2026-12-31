import { t } from "@/i18n/server";
import { receiptResponse, refreshReceiptPages } from "@/server/receipt-response";
import { linkReceiptBatch, type ReceiptBatchLinkPair } from "@/server/receipts";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ companyId: string }> },
) {
  const { companyId } = await params;
  return receiptResponse(async (userId) => {
    const input = await request.json().catch(() => null);
    if (!Array.isArray(input?.pairs)) {
      return Response.json({ error: t("server.receiptBatchEmpty") }, { status: 400 });
    }
    const result = await linkReceiptBatch(userId, companyId, input.pairs as ReceiptBatchLinkPair[]);
    refreshReceiptPages(companyId);
    return Response.json(result, { status: 200 });
  });
}
