import { AlertTriangle } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { AuthMark } from "@/components/ui/auth-mark";
import { ResetPasswordForm } from "./reset-password-form";

export const metadata: Metadata = { title: "Choose a new password" };
export const dynamic = "force-dynamic";

/**
 * Landing page for the password reset email. Better Auth's
 * /api/auth/reset-password/:token checks the token and redirects here with
 * ?token=…; an expired or reused link arrives with ?error=INVALID_TOKEN.
 */
export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; error?: string }>;
}) {
  const { token, error } = await searchParams;
  const invalid = Boolean(error) || !token || token.length > 512;

  return (
    <div className="flex flex-col gap-7">
      <AuthMark />
      {invalid ? (
        <div className="card flex flex-col items-center gap-4 rounded-[28px] px-5 py-7 text-center">
          <span className="bg-warning/12 text-warning grid size-16 place-items-center rounded-full">
            <AlertTriangle size={30} strokeWidth={1.6} aria-hidden />
          </span>
          <div className="flex flex-col gap-2">
            <h1 className="text-xl font-bold">This link is invalid or expired</h1>
            <p className="text-muted text-sm leading-relaxed">
              Password reset links work for 1 hour and can be used once. Request a fresh
              one and try again.
            </p>
          </div>
          <Link
            href="/forgot-password"
            className="bg-accent text-canvas flex h-12 w-full items-center justify-center rounded-full px-6 font-semibold active:scale-[0.99]"
          >
            Request a new link
          </Link>
          <Link
            href="/signin"
            className="text-muted text-sm underline underline-offset-4"
          >
            Back to log in
          </Link>
        </div>
      ) : (
        <ResetPasswordForm token={token as string} />
      )}
    </div>
  );
}
