import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { isAgeVerified } from "./verified";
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

/** Raw session read. Returns null when signed out. */
export async function getSession(): Promise<Session | null> {
  const result = await getAuth().api.getSession({ headers: await headers() });
  if (!result?.user) return null;
  return result as unknown as Session;
}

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
 */
export async function requireEligibleUser(): Promise<Session> {
  const session = await requireSession();
  if (!(await isAgeVerified(session.user.id))) {
    redirect("/onboarding/age");
  }
  return session;
}
