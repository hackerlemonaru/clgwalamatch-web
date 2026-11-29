import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { isAgeVerified } from "@/lib/auth/verified";
import { googleAuthEnabled } from "@/lib/env";
import { AuthMark } from "@/components/ui/auth-mark";
import { SigninForm } from "./signin-form";

export const metadata: Metadata = { title: "Log in" };
export const dynamic = "force-dynamic";

export default async function SigninPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  // Only same-origin relative paths are accepted as a post-login destination.
  const safeNext =
    next && next.startsWith("/") && !next.startsWith("//") ? next : "/discover";

  // Already signed in: show them the app, not a login form with no way out.
  const session = await getSession();
  if (session?.user) {
    redirect((await isAgeVerified(session.user.id)) ? safeNext : "/onboarding/age");
  }

  return (
    <div className="flex flex-col gap-7">
      <AuthMark />
      <SigninForm next={safeNext} googleEnabled={googleAuthEnabled()} />
    </div>
  );
}
