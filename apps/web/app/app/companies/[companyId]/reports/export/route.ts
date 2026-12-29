import { t } from "@/i18n";
import { t as tServer } from "@/i18n/server";
import { reportPeriod } from "@/lib/reports";
import { AccountantPackError, exportAccountantPack } from "@/server/export";
import { getUser } from "@/server/session";

type Context = { params: Promise<{ companyId: string }> };

export async function GET(request: Request, { params }: Context) {
  const user = await getUser();
  if (!user) return Response.json({ error: tServer("server.companyUnavailable") }, { status: 401 });

  const { companyId } = await params;
  const { searchParams } = new URL(request.url);
  const today = new Date().toISOString().slice(0, 10);
  const period = reportPeriod(
    {
      from: searchParams.get("from") ?? undefined,
      to: searchParams.get("to") ?? undefined,
      month: searchParams.get("month") ?? undefined,
    },
    today,
  );
  if (!period) return Response.json({ error: tServer("server.dateRangeInvalid") }, { status: 400 });

  try {
    const { fileName, bytes } = await exportAccountantPack(user.id, companyId, period);
    const encoded = encodeURIComponent(fileName).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16)}`,
    );
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": `attachment; filename="${fileName}"; filename*=UTF-8''${encoded}`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof AccountantPackError) {
      return Response.json(
        { error: error.message },
        { status: error.code === "not-found" ? 404 : 400 },
      );
    }
    return Response.json({ error: t("reportExport.accountantPackFailed") }, { status: 500 });
  }
}
