import { t } from "@/i18n/server";
import type { ReceiptMetadataUpdateInput } from "@/lib/receipts";
import { receiptResponse, refreshReceiptPages } from "@/server/receipt-response";
import { rescanReceiptMetadata, updateReceiptMetadata } from "@/server/receipts";

type Context = { params: Promise<{ companyId: string; receiptId: string }> };

export async function PATCH(request: Request, { params }: Context) {
  const { companyId, receiptId } = await params;
  return receiptResponse(async (userId) => {
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return Response.json({ error: t("server.receiptMetadataInvalid") }, { status: 400 });
    }
    const receipt = await updateReceiptMetadata(
      userId,
      companyId,
      receiptId,
      input as ReceiptMetadataUpdateInput,
    );
    refreshReceiptPages(companyId);
    return Response.json(receipt, { status: 200 });
  });
}

export async function POST(_request: Request, { params }: Context) {
  const { companyId, receiptId } = await params;
  return receiptResponse(async (userId) => {
    const receipt = await rescanReceiptMetadata(userId, companyId, receiptId);
    refreshReceiptPages(companyId);
    return Response.json(receipt, { status: 200 });
  });
}
