import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/admin/access";
import { AdminNav } from "./admin-nav";

export const metadata: Metadata = {
  title: { default: "Admin", template: "%s · admin" },
  robots: { index: false, follow: false, nocache: true },
};

export const dynamic = "force-dynamic";

/**
 * Every admin page render re-checks the session + allowlist here. There is no
 * client-side gate and no way to reach a child by URL without passing this.
 * A signed-out, ordinary, or allowlist-unset visitor gets the app's normal 404.
 */
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const session = await requireAdmin();
  if (!session) notFound();

  return (
    <div className="min-h-dvh bg-[var(--color-canvas)]">
      <AdminNav email={session.user.email} />
      <main className="mx-auto w-full max-w-[1180px] px-4 pt-4 pb-16 sm:px-6">
        {children}
      </main>
    </div>
  );
}
