import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthMark } from "@/components/ui/auth-mark";
import { getSession } from "@/lib/auth/session";
import { AppHandoff } from "./app-handoff-client";

export const metadata: Metadata = { title: "Return to the app" };
export const dynamic = "force-dynamic";

function safeNext(raw: string | undefined): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/discover";
}

/**
 * Landing page after Google OAuth when it was started from the Android app
 * (`/api/app/google-start` sets callbackURL to this page with app=1).
 *
 * Desktop Google sign-in never comes here: a plain /app-handoff visit (or one
 * without app=1) just continues into the app in the browser.
 */
export default async function AppHandoffPage({
  searchParams,
}: {
  searchParams: Promise<{ app?: string; next?: string }>;
}) {
  const params = await searchParams;
  const next = safeNext(params.next);
  if (params.app !== "1") redirect(next);

  const session = await getSession();
  if (!session?.user) {
    redirect(`/signin?next=${encodeURIComponent(next)}`);
  }

  return (
    <div className="flex flex-col gap-7">
      <AuthMark />
      <AppHandoff next={next} />
    </div>
  );
}
