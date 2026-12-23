"use client";

import { useEffect, useState } from "react";

/**
 * Returns null during SSR and the first client render (so hydration output is
 * deterministic), then the current epoch time and refreshes it periodically.
 */
export function useMountedNow(intervalMs = 60_000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
