import { t } from "@/i18n/server";
import { readReceiptFile, setReceiptLink } from "@/server/receipts";
import { receiptResponse, refreshReceiptPages } from "@/server/receipt-response";

type Context = { params: Promise<{ companyId: string; receiptId: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { companyId, receiptId } = await params;
  return receiptResponse(async (userId) => {
    const { bytes, receipt } = await readReceiptFile(userId, companyId, receiptId);
    const name = encodeURIComponent(receipt.fileName).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16)}`,
    );
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": receipt.contentType,
        "Content-Length": String(bytes.length),
        "Content-Disposition": `inline; filename*=UTF-8''${name}`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'self'",
      },
    });
  });
}

function validId(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length > 0 && value.length <= 128);
}

export async function PATCH(request: Request, { params }: Context) {
  const { companyId, receiptId } = await params;
  return receiptResponse(async (userId) => {
    const input = await request.json().catch(() => null);
    if (!validId(input?.transactionId) || !validId(input?.expectedTransactionId))
      return Response.json({ error: t("server.receiptLinkSelectionRequired") }, { status: 400 });
    await setReceiptLink(
      userId,
      companyId,
      receiptId,
      input.expectedTransactionId,
      input.transactionId,
    );
    refreshReceiptPages(companyId);
    return new Response(null, { status: 204 });
  });
}
