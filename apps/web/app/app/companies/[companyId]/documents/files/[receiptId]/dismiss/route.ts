import { t } from "@/i18n/server";
import { receiptResponse, refreshReceiptPages } from "@/server/receipt-response";
import { dismissReceiptMatch } from "@/server/receipts";

type Context = { params: Promise<{ companyId: string; receiptId: string }> };

export async function POST(request: Request, { params }: Context) {
  const { companyId, receiptId } = await params;
  return receiptResponse(async (userId) => {
    const input = await request.json().catch(() => null);
    if (
      typeof input?.transactionId !== "string" ||
      input.transactionId.length === 0 ||
      input.transactionId.length > 128
    ) {
      return Response.json({ error: t("server.receiptLinkSelectionRequired") }, { status: 400 });
    }
    await dismissReceiptMatch(userId, companyId, receiptId, input.transactionId);
    refreshReceiptPages(companyId);
    return new Response(null, { status: 204 });
  });
}
