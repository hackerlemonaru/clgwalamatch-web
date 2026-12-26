"use client";

import { LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { authClient } from "@/lib/auth/client";
import { clearAllChatmeshCaches } from "@/lib/chatmesh/client/store";
import { disconnectRealtime } from "@/lib/chatmesh/realtime/client";

export function SignOutButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);

  return (
    <button
      type="button"
      disabled={pending}
      onClick={async () => {
        setPending(true);
        // Close realtime sockets before the session ends so no connection or
        // listener survives logout, then wipe the account-isolated cache.
        disconnectRealtime();
        await clearAllChatmeshCaches().catch(() => undefined);
        await authClient.signOut();
        router.replace("/");
        router.refresh();
      }}
      className="border-line bg-surface text-danger active:bg-raised flex h-12 w-full items-center justify-between rounded-xl border px-4 text-left disabled:opacity-60"
    >
      <span className="text-base">Log out</span>
      <LogOut size={18} strokeWidth={1.5} aria-hidden />
    </button>
  );
}
