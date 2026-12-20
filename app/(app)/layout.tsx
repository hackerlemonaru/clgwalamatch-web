import { CallRinger } from "@/components/app/call-ringer";
import { DesktopSidebar } from "@/components/app/desktop-sidebar";
import { SafetyBeacon } from "@/components/app/safety-beacon";
import { TabBar } from "@/components/app/tab-bar";
import { requireEligibleUser } from "@/lib/auth/session";
import { buildRealtimeClientConfig } from "@/lib/chatmesh/realtime/select";

// Everything behind the 18+ gate is per-session; never prerender it.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // Layout and page share this read: requireEligibleUser is request-cached.
  const session = await requireEligibleUser();
  const realtime = await buildRealtimeClientConfig({ userId: session.user.id });

  return (
    <>
      <DesktopSidebar />
      <div className="flex flex-1 flex-col lg:pl-[84px] xl:pl-[240px]">
        <main className="pb-tabbar flex flex-1 flex-col lg:pb-0">
          <div className="mx-auto flex w-full max-w-[1100px] flex-1 flex-col lg:px-4">
            {children}
          </div>
        </main>
      </div>
      <TabBar />
      <SafetyBeacon />
      {/* A call must reach you anywhere in the app, not only inside its chat. */}
      <CallRinger realtime={realtime} />
    </>
  );
}
