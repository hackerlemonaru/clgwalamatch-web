import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { accountState } from "@/lib/admin/account-status";
import { SignOutButton } from "@/app/(app)/settings/sign-out-button";

export const metadata: Metadata = {
  title: "Account unavailable",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

/**
 * Where a frozen or banned account lands.
 *
 * Outside the (app) layout on purpose: that layout calls requireEligibleUser,
 * which would bounce back here forever. Friendly copy, no moderation reason and
 * no admin detail leaks to the person.
 */
export default async function AccountFrozenPage() {
  const session = await getSession();
  if (!session?.user?.id) redirect("/signin");

  const state = await accountState(session.user.id);
  if (state === "active") redirect("/discover");

  const frozen = state === "frozen";

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col justify-center gap-6 px-6 py-12">
      <div className="raise flex flex-col gap-3 p-6">
        <p className="text-accent text-[10px] font-extrabold tracking-[0.18em] uppercase">
          {frozen ? "Paused" : "Unavailable"}
        </p>
        <h1 className="text-2xl">
          {frozen ? "Your account is on a break" : "This account can't be used"}
        </h1>
        <p className="text-muted text-[14px] leading-relaxed">
          {frozen
            ? "Your profile is hidden while the team reviews something. You can sign in again once it is sorted."
            : "Access to this account has been closed. Your safety records are kept, but the profile is no longer listed."}
        </p>
        <p className="text-muted text-[13px] leading-relaxed">
          Think this is a mistake? Write to{" "}
          <a
            className="text-accent underline underline-offset-2"
            href="mailto:grievance@clgwalamatch.in"
          >
            grievance@clgwalamatch.in
          </a>{" "}
          from this email address.
        </p>
      </div>
      <SignOutButton />
    </main>
  );
}
