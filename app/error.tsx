"use client";

import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { logger } from "@/lib/observability/logger";

/** Never a blank white crash: warm copy and one obvious way forward. */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    logger.error("client_error", { digest: error.digest ?? "none" });
  }, [error]);

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-8 text-center">
      <h1 className="text-lg font-semibold">That didn&apos;t load properly</h1>
      <p className="text-muted max-w-[32ch] text-sm">
        Something on our side slipped. Your matches and messages are safe — try again.
      </p>
      <Button onClick={reset}>Try again</Button>
    </div>
  );
}
