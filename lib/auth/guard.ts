import { accountState } from "@/lib/admin/account-status";
import { getSession } from "@/lib/auth/session";
import { isAgeVerified } from "@/lib/auth/verified";

/**
 * Action-level guard. Server actions cannot redirect, so they answer with the
 * stable error contract instead. Returns null when the caller may write.
 */
export async function requireVerifiedUserId(): Promise<string | null> {
  const session = await getSession();
  if (!session?.user?.id) return null;
  if (!(await isAgeVerified(session.user.id))) return null;
  // A frozen or banned account may not write through any action.
  if ((await accountState(session.user.id)) !== "active") return null;
  return session.user.id;
}
