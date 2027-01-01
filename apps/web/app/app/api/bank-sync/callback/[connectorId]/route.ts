import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { abortBankOAuthState, completeBankOAuthCallback } from "@/server/bank-sync";
import { handleBankOAuthCallback } from "@/server/bank-sync/oauth-callback";
import { getUser } from "@/server/session";

function revalidateCompanyPaths(companyId: string) {
  const base = `/app/companies/${companyId}`;
  revalidatePath(base);
  revalidatePath(`${base}/bank-accounts`);
  revalidatePath(`${base}/transactions`);
  revalidatePath(`${base}/reports`);
  revalidatePath(`${base}/reports/profit-and-loss`);
  revalidatePath(`${base}/reports/balance-sheet`);
  revalidatePath(`${base}/reports/vat-return`);
  revalidatePath(`${base}/reports/director-loans`);
  revalidatePath(`${base}/reports/bank-statements`);
}

export async function GET(request: Request, context: { params: Promise<{ connectorId: string }> }) {
  const { connectorId } = await context.params;
  const result = await handleBankOAuthCallback(request, connectorId, {
    getUser,
    abortOAuthState: abortBankOAuthState,
    completeOAuthCallback: completeBankOAuthCallback,
    revalidateCompanyPaths,
  });
  if (result.kind === "json") {
    return NextResponse.json(result.body, { status: result.status });
  }
  return NextResponse.redirect(result.location, 303);
}
