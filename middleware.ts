import { NextResponse, type NextRequest } from "next/server";

/**
 * Cheap edge gate: no session cookie -> straight to sign-in.
 *
 * This is UX only. Real authorization (session validity, 18+, blocks) happens
 * server-side in layouts/actions with requireEligibleUser(). We deliberately do
 * not import Better Auth here: its cookie utilities pull Node APIs that the
 * Edge runtime lacks.
 */
const PROTECTED = [
  "/onboarding",
  "/discover",
  "/matches",
  "/samachar",
  "/chat",
  "/events",
  "/settings",
] as const;

// Better Auth prefixes the cookie with our cookiePrefix, and adds __Secure- in
// production because the cookie is Secure there.
const SESSION_COOKIES = ["cwm.session_token", "__Secure-cwm.session_token"] as const;

function isProtected(pathname: string): boolean {
  return PROTECTED.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (!isProtected(pathname)) return NextResponse.next();

  const hasSession = SESSION_COOKIES.some((name) =>
    Boolean(request.cookies.get(name)?.value),
  );
  if (hasSession) return NextResponse.next();

  const url = request.nextUrl.clone();
  url.pathname = "/signin";
  url.search = "";
  url.searchParams.set("next", `${pathname}${search}`);
  return NextResponse.redirect(url);
}

export const config = {
  matcher: [
    "/onboarding/:path*",
    "/onboarding",
    "/discover/:path*",
    "/matches/:path*",
    "/samachar/:path*",
    "/chat/:path*",
    "/events/:path*",
    "/settings/:path*",
  ],
};
