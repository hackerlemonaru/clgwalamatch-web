"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Re-renders the server dashboard periodically while the tab is visible. */
export function InfrastructureAutoRefresh({ seconds = 15 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, seconds * 1000);
    return () => window.clearInterval(timer);
  }, [router, seconds]);
  return null;
}
