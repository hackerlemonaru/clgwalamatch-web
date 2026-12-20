import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { accountGate } from "./verified";
import { needsGender } from "./gender";
import { getAuth } from "./server";

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  collegeId: number | null;
  ageVerifiedAt: Date | null;
};

export type Session = {
  user: SessionUser;
  session: { id: string; expiresAt: Date };
};

/**
 * Raw session read. Returns null when signed out.
 *
 * Wrapped in React `cache` so the layout and the page share one read per
 * request instead of each hitting the database: a tab tap used to pay for the
 * session lookup twice before rendering a single row.
 */
export const getSession = cache(async (): Promise<Session | null> => {
  const result = await getAuth().api.getSession({ headers: await headers() });
  if (!result?.user) return null;
  return result as unknown as Session;
});

/** Any signed-in user. Used for onboarding, which runs before age verification. */
export async function requireSession(nextPath?: string): Promise<Session> {
  const session = await getSession();
  if (!session) {
    redirect(nextPath ? `/signin?next=${encodeURIComponent(nextPath)}` : "/signin");
  }
  return session;
}

/**
 * Signed in AND 18+ verified. Everything in the product (discover, matches,
 * chat, settings) goes through this, not through the middleware alone.
 *
 * Also request-cached: layout + page + any nested server component see one
 * session read and one verification read.
 */
export const requireEligibleUser = cache(async (): Promise<Session> => {
  const session = await requireSession();
  // One fail-closed gate read covers 18+, deletion and moderation state.
  const gate = await accountGate(session.user.id);
  if (gate === "underage") {
    redirect("/onboarding/age");
  }
  if (gate === "frozen" || gate === "banned") {
    redirect(`/account-frozen?state=${gate}`);
  }
  if (gate === "revoked") {
    redirect("/signin");
  }
  if (gate === "unavailable") {
    // Fail closed: do not render protected data when the gate cannot answer.
    throw new Error("Account check is temporarily unavailable.");
  }
  // One-time gender completion for accounts created before the field existed
  // (and for Google accounts that skipped it).
  if (await needsGender(session.user.id)) {
    redirect("/onboarding/gender");
  }
  return session;
});

/**
 * For pages that need the user id but not the whole gate cascade. Same cache
 * entry as requireEligibleUser, so it is free after the first call.
 */
export async function currentUserId(): Promise<string> {
  const session = await requireEligibleUser();
  return session.user.id;
}
