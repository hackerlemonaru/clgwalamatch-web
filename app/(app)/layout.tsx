import { CallRinger } from "@/components/app/call-ringer";
import { SafetyBeacon } from "@/components/app/safety-beacon";
import { TabBar } from "@/components/app/tab-bar";
import { requireEligibleUser } from "@/lib/auth/session";

// Everything behind the 18+ gate is per-session; never prerender it.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // Layout and page share this read: requireEligibleUser is request-cached.
  await requireEligibleUser();

  return (
    <>
      <main className="pb-tabbar flex flex-1 flex-col">{children}</main>
      <TabBar />
      <SafetyBeacon />
      {/* A call must reach you anywhere in the app, not only inside its chat. */}
      <CallRinger />
    </>
  );
}
