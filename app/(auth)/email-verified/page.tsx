import { AlertTriangle, Check } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { AuthMark } from "@/components/ui/auth-mark";

export const metadata: Metadata = { title: "Email verified" };
export const dynamic = "force-dynamic";

/**
 * Where the link in the confirmation email lands. Better Auth verifies the
 * token in /api/auth/verify-email (auto-signing in this browser when it
 * works) and redirects here; any error arrives as ?error=CODE.
 */
export default async function EmailVerifiedPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  const failed = Boolean(error);
  const expired = error === "TOKEN_EXPIRED";

  return (
    <div className="flex flex-col gap-7">
      <AuthMark />
      <div className="card flex flex-col items-center gap-4 rounded-[28px] px-5 py-7 text-center">
        <span
          className={
            failed
              ? "bg-warning/12 text-warning grid size-16 place-items-center rounded-full"
              : "bg-success/12 text-success grid size-16 place-items-center rounded-full"
          }
        >
          {failed ? (
            <AlertTriangle size={30} strokeWidth={1.6} aria-hidden />
          ) : (
            <Check size={32} strokeWidth={2.4} aria-hidden />
          )}
        </span>
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">
            {failed
              ? expired
                ? "This link has expired"
                : "This link is not valid"
              : "Email verified"}
          </h1>
          <p className="text-muted text-sm leading-relaxed">
            {failed
              ? "Go back to clgwalamatch and tap Resend email on the waiting screen — or log in to get a fresh link."
              : "Your email is confirmed. Return to the app — it will continue on its own. Or tap below to keep going in this browser."}
          </p>
        </div>
        {failed ? (
          <Link
            href="/signin"
            className="bg-accent text-canvas flex h-12 w-full items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
          >
            Go to log in
          </Link>
        ) : (
          <>
            <Link
              href="/onboarding"
              className="bg-accent text-canvas flex h-12 w-full items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
            >
              Continue to clgwalamatch
            </Link>
            <p className="text-disabled text-[11px] leading-relaxed">
              On a phone? It is fine if the link opened in Chrome — go back to the app; it
              signs you in automatically.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
