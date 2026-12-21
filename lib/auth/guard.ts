import { accountGate } from "@/lib/auth/verified";
import { getSession } from "@/lib/auth/session";

/**
 * Action-level guard. Server actions cannot redirect, so they answer with the
 * stable error contract instead. Returns null when the caller may write.
 * The age, deletion and moderation checks are one query and fail closed.
 */
export async function requireVerifiedUserId(): Promise<string | null> {
  const session = await getSession();
  if (!session?.user?.id) return null;
  if ((await accountGate(session.user.id)) !== "ok") return null;
  return session.user.id;
}

export type GuardedUser =
  | { ok: true; userId: string; sessionId: string | null }
  | {
      ok: false;
      code: "AUTH_UNAUTHENTICATED" | "AUTH_REVOKED" | "AUTH_UNDERAGE" | "UNAVAILABLE";
    };

/** Detailed form for routes that must distinguish revoked from unauthenticated. */
export async function requireVerifiedUserDetailed(): Promise<GuardedUser> {
  const session = await getSession();
  if (!session?.user?.id) return { ok: false, code: "AUTH_UNAUTHENTICATED" };
  const state = await accountGate(session.user.id);
  if (state === "ok")
    return { ok: true, userId: session.user.id, sessionId: session.session?.id ?? null };
  if (state === "underage") return { ok: false, code: "AUTH_UNDERAGE" };
  if (state === "unavailable") return { ok: false, code: "UNAVAILABLE" };
  return { ok: false, code: "AUTH_REVOKED" };
}
