import { NextResponse, type NextRequest } from "next/server";
import { getAuth } from "@/lib/auth/server";
import { appOrigin, googleAuthEnabled } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Starts Google OAuth for the Android app inside the Chrome Custom Tab.
 *
 * Google refuses to run OAuth in an embedded WebView, and a Custom Tab does not
 * share cookies with the app WebView. So the whole start (state cookie) and
 * callback must happen in Chrome. This GET endpoint runs Better Auth's
 * /sign-in/social server-side, forwards its state cookie and redirects Chrome
 * to Google; the callback then lands on /app-handoff, which sends a one-time
 * token back to the app over clgwalamatch://auth.
 */
export async function GET(request: NextRequest) {
  const origin = appOrigin();
  const nextParam = request.nextUrl.searchParams.get("next") ?? "/discover";
  const next =
    nextParam.startsWith("/") && !nextParam.startsWith("//") ? nextParam : "/discover";
  const fallback = NextResponse.redirect(
    `${origin}/signin?next=${encodeURIComponent(next)}`,
  );

  if (!googleAuthEnabled()) return fallback;

  const callbackURL = `/app-handoff?app=1&next=${encodeURIComponent(next)}`;

  try {
    const auth = getAuth();
    const social = await auth.handler(
      new Request(`${origin}/api/auth/sign-in/social`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          cookie: request.headers.get("cookie") ?? "",
          "user-agent": request.headers.get("user-agent") ?? "",
        },
        body: JSON.stringify({ provider: "google", callbackURL }),
      }),
    );

    const payload = (await social.json().catch(() => null)) as {
      url?: string;
    } | null;
    if (!social.ok || !payload?.url) return fallback;

    const response = NextResponse.redirect(payload.url, 302);
    const cookies =
      typeof social.headers.getSetCookie === "function"
        ? social.headers.getSetCookie()
        : [];
    for (const cookie of cookies) {
      response.headers.append("set-cookie", cookie);
    }
    return response;
  } catch {
    return fallback;
  }
}
