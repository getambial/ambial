import { t } from "@/i18n/server";
import "server-only";
import { revalidatePath } from "next/cache";
import { ReceiptError } from "./receipts";
import { getUser } from "./session";

export async function receiptResponse(
  action: (userId: string) => Promise<Response>,
): Promise<Response> {
  const user = await getUser();
  if (!user) return Response.json({ error: t("server.receiptSignInRequired") }, { status: 401 });
  try {
    return await action(user.id);
  } catch (error) {
    if (!(error instanceof ReceiptError)) throw error;
    const status = error.code === "not-found" ? 404 : error.code === "conflict" ? 409 : 400;
    return Response.json({ error: error.message }, { status });
  }
}

export function refreshReceiptPages(companyId: string) {
  const companyPath = `/app/companies/${encodeURIComponent(companyId)}`;
  revalidatePath(`${companyPath}/documents`);
  revalidatePath(`${companyPath}/transactions`);
}
