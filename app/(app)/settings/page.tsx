import { eq } from "drizzle-orm";
import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { colleges, users } from "@/lib/db/schema";
import { SignOutButton } from "./sign-out-button";

export const metadata: Metadata = { title: "Profile" };
export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const session = await requireEligibleUser();

  const [row] = await getDb()
    .select({
      name: users.name,
      email: users.email,
      collegeName: colleges.name,
      collegeCity: colleges.city,
    })
    .from(users)
    .leftJoin(colleges, eq(users.collegeId, colleges.id))
    .where(eq(users.id, session.user.id))
    .limit(1);

  return (
    <div className="pt-safe flex flex-col gap-6 px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-bold">{row?.name ?? session.user.name}</h1>
        <p className="text-muted text-sm">
          {row?.collegeName ?? "No college selected"}
          {row?.collegeCity ? ` · ${row.collegeCity}` : ""}
        </p>
      </header>

      <section className="rounded-card border-line bg-surface border p-4">
        <dl className="flex flex-col gap-3 text-sm">
          <div className="flex items-center justify-between gap-4">
            <dt className="text-muted">Email</dt>
            <dd className="truncate">{row?.email ?? session.user.email}</dd>
          </div>
          <div className="flex items-center justify-between gap-4">
            <dt className="text-muted">Age check</dt>
            <dd className="text-success">18+ verified</dd>
          </div>
        </dl>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-muted text-sm font-semibold">Account</h2>
        <SignOutButton />
      </section>

      <p className="text-disabled pb-4 text-xs">
        Profile editing, blocked list and account deletion arrive in Part 3. Safety
        controls are never behind a paywall.
      </p>
    </div>
  );
}
