import { toNextJsHandler } from "better-auth/next-js";
import { getAuth, withSignUpGate } from "@/server/auth";
import { getDatabase } from "@/server/database";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return toNextJsHandler(getAuth()).GET(request);
}

export async function POST(request: Request) {
  const pathname = new URL(request.url).pathname;
  const handler = toNextJsHandler(getAuth());
  if (pathname.startsWith("/app/api/auth/sign-up")) {
    return withSignUpGate(
      getDatabase(),
      () => handler.POST(request),
      () =>
        Response.json(
          { code: "SIGNUP_DISABLED", message: "New account registration is closed." },
          { status: 403 },
        ),
    );
  }
  return handler.POST(request);
}
