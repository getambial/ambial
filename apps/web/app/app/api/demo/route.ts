import { getAuth } from "@/server/auth";
import { allowedOrigins } from "@/server/auth-origins";
import { getDatabase } from "@/server/database";
import { DEMO_EMAIL, demoPassword, ensureDemoWorkspace, isDemoEnabled } from "@/server/demo";

function isTrustedDemoOrigin(request: Request): boolean {
  const baseURL = process.env.BETTER_AUTH_URL;
  if (!baseURL) return false;
  const trusted = new Set<string>([
    new URL(baseURL).origin,
    ...allowedOrigins(baseURL, process.env.NODE_ENV, process.env.AMBIAL_TRUSTED_ORIGINS),
  ]);
  const origin = request.headers.get("origin");
  if (origin) return trusted.has(origin);
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return trusted.has(new URL(referer).origin);
    } catch {
      return false;
    }
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  // Allow same-origin browser submits and direct non-browser requests (no Origin/Referer/Sec-Fetch-Site).
  return !fetchSite || fetchSite === "same-origin" || fetchSite === "none";
}

async function signInDemo(
  auth: ReturnType<typeof getAuth>,
  request: Request,
  userId: string,
): Promise<Response> {
  const password = demoPassword();
  const attempt = () =>
    auth.api.signInEmail({
      body: { email: DEMO_EMAIL, password },
      headers: request.headers,
      asResponse: true,
    });

  let response = await attempt();
  if (response.status === 401) {
    // Only re-sync the demo password hash on invalid credentials (never on 429 rate limits).
    const ctx = await auth.$context;
    const hashed = await ctx.password.hash(password);
    await getDatabase().query(
      `UPDATE account SET password = $2, "updatedAt" = CURRENT_TIMESTAMP
       WHERE "userId" = $1 AND "providerId" = 'credential'`,
      [userId, hashed],
    );
    response = await attempt();
  }
  return response;
}

export async function POST(request: Request) {
  if (!isDemoEnabled()) {
    return new Response("Not found", { status: 404 });
  }
  if (!isTrustedDemoOrigin(request)) {
    return Response.json({ error: "Invalid request origin." }, { status: 403 });
  }

  const auth = getAuth();
  const { userId, companyId } = await ensureDemoWorkspace(getDatabase(), (body) =>
    auth.api.signUpEmail({ body }),
  );

  const signInResponse = await signInDemo(auth, request, userId);
  if (!signInResponse.ok) {
    return Response.json({ error: "Demo sign-in failed." }, { status: 500 });
  }

  // Use a relative Location so redirects never leak Docker's internal 0.0.0.0:3000 hostname behind a proxy.
  const headers = new Headers();
  headers.set("Location", `/app/companies/${companyId}`);
  headers.set("Cache-Control", "no-store");
  for (const cookie of signInResponse.headers.getSetCookie()) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(null, { status: 303, headers });
}
