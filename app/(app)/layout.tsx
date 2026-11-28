import { TabBar } from "@/components/app/tab-bar";
import { requireEligibleUser } from "@/lib/auth/session";

// Everything behind the 18+ gate is per-session; never prerender it.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  await requireEligibleUser();

  return (
    <>
      <main className="pb-tabbar flex flex-1 flex-col">{children}</main>
      <TabBar />
    </>
  );
}
