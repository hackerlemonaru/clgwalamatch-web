import { NextResponse } from "next/server";
import { getSession, type Session } from "@/lib/auth/session";
import { isAdminEmail } from "@/lib/env";
import { clientIp } from "@/lib/http/client-ip";
import { checkLimit } from "@/lib/ratelimit";

/**
 * The only admin authorization gate.
 *
 * Rules encoded here, not in the UI:
 *  - a valid session is not enough; the session email must be in ADMIN_EMAILS,
 *  - an unset allowlist means nobody is an admin (fail closed),
 *  - every failure is a 404, never a 403, so the console leaves no oracle,
 *  - every admin API call re-runs this — pages cannot be cached into access.
 */
export async function getAdminSession(): Promise<Session | null> {
  const session = await getSession();
  if (!session?.user?.id) return null;
  if (!isAdminEmail(session.user.email)) return null;
  /**
   * The allowlist is only as strong as control of the address. Password
   * signup leaves emailVerified false, so an allowlisted address could be
   * registered by anyone who guessed it. Google sign-in proves ownership and
   * sets this flag; without it the console stays a 404.
   */
  const verified = (session.user as { emailVerified?: boolean }).emailVerified === true;
  if (!verified) return null;
  return session;
}

/** Page guard: null means "render notFound()". */
export async function requireAdmin(): Promise<Session | null> {
  return getAdminSession();
}

type GuardOptions = { mutation?: boolean };

/**
 * API guard. Returns a ready 404 response when the caller is not an allowlisted
 * admin, or null when the handler may continue.
 *
 * Mutations additionally require same-origin + JSON, matching the app's CSRF
 * stance, and are rate limited per admin account.
 */
export async function adminApiGuard(
  request: Request,
  options: GuardOptions = {},
): Promise<NextResponse | null> {
  const session = await getAdminSession();
  if (!session) {
    // Same body for signed-out, non-admin and unset allowlist. No oracle.
    return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
  }

  if (
    !(await checkLimit(options.mutation ? "adminMutation" : "adminRead", session.user.id))
  ) {
    return NextResponse.json({ ok: false, code: "RATE_LIMITED" }, { status: 429 });
  }

  if (options.mutation) {
    if (!isSameOrigin(request)) {
      return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
    }
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 415 });
    }
  }

  return null;
}

/** True when the request came from this app's own origin. */
export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;

  const expected = process.env.APP_ORIGIN?.replace(/\/$/, "");
  if (expected && origin === expected) return true;

  // Local dev may be reached by either loopback spelling.
  if (process.env.NODE_ENV !== "production") {
    return origin === "http://localhost:3100" || origin === "http://127.0.0.1:3100";
  }

  // Behind a proxy the request's own host is still authoritative for CSRF.
  const host = request.headers.get("host");
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Server-derived IP, only ever used for the audit hash. */
export function adminRequestIp(request: Request): string {
  return clientIp(request);
}
