import { getPublicCreditNote } from "@/server/invoices";
import { pdfDownloadResponse, renderCreditNotePdf } from "@/server/pdf/render";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ token: string }> };

export async function GET(request: Request, { params }: RouteContext): Promise<Response> {
  const { token } = await params;
  const record = await getPublicCreditNote(token);
  if (!record) {
    return new Response("Not found", {
      status: 404,
      headers: {
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex, nofollow",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const url = new URL(request.url);
  const disposition = url.searchParams.get("disposition") === "inline" ? "inline" : "attachment";
  const pdf = await renderCreditNotePdf(record);
  return pdfDownloadResponse(pdf, disposition);
}
