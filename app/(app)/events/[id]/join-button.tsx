"use client";

import { Check, Loader2, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { joinEvent, leaveEvent } from "@/server/actions/events";

/** Optimistic join/leave: the button flips on tap, the server is asked after. */
export function JoinButton({
  eventId,
  joined,
  full,
}: {
  eventId: string;
  joined: boolean;
  full: boolean;
}) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "busy">("idle");
  const [isIn, setIsIn] = useState(joined);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    if (state === "busy") return;
    const next = !isIn;
    setIsIn(next);
    setState("busy");
    setError(null);

    if (typeof navigator !== "undefined" && "vibrate" in navigator) {
      navigator.vibrate?.(12);
    }

    const result = next ? await joinEvent({ eventId }) : await leaveEvent({ eventId });

    setState("idle");

    if (!result.ok) {
      setIsIn(!next);
      setError(result.message);
      return;
    }
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={() => void toggle()}
        disabled={(full && !isIn) || state === "busy"}
        className={[
          "tap flex h-13 w-full items-center justify-center gap-2 rounded-full text-[15px] font-bold",
          isIn
            ? "text-ink border border-white/12 bg-white/6"
            : full
              ? "text-disabled bg-white/6"
              : "accent-gradient text-canvas shadow-[0_12px_30px_-12px_rgba(255,77,109,0.95)]",
        ].join(" ")}
      >
        {state === "busy" ? (
          <Loader2 size={18} className="animate-spin" aria-hidden />
        ) : isIn ? (
          <Check size={18} strokeWidth={2.5} aria-hidden />
        ) : (
          <Plus size={18} strokeWidth={2.5} aria-hidden />
        )}
        {full && !isIn ? "Event is full" : isIn ? "You're going" : "Join this event"}
      </button>
      {error ? (
        <p role="alert" className="bg-danger/10 text-danger rounded-xl px-3 py-2 text-xs">
          {error}
        </p>
      ) : null}
    </div>
  );
}
