"use client";

import { Heart, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { likeUser } from "@/server/actions/discovery";

/**
 * Compact "like back" affordance for the small photo tiles in Matches.
 *
 * It used to be a full-width bright pink bar sitting on the photo, which read
 * as a call-to-action button from a settings screen. Now it is a quiet glass
 * pill with an accent heart: present, but the face stays the loudest thing in
 * the card.
 */
export function LikeBackButton({ targetId, name }: { targetId: string; name: string }) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "busy" | "matched">("idle");

  async function likeBack() {
    setState("busy");
    const result = await likeUser({ targetId, idempotencyKey: crypto.randomUUID() });
    if (!result.ok) {
      setState("idle");
      return;
    }
    setState("matched");
    router.refresh();
  }

  return (
    <button
      type="button"
      onClick={() => void likeBack()}
      disabled={state !== "idle"}
      aria-label={state === "matched" ? `Matched with ${name}` : `Like ${name} back`}
      className={[
        "tap inline-flex h-7 items-center gap-1.5 self-start rounded-full border px-2.5",
        "text-[10px] font-bold tracking-tight backdrop-blur-md",
        state === "matched"
          ? "border-[var(--color-success)]/40 bg-[var(--color-success)]/18 text-[#7ce9bb]"
          : "border-white/18 bg-black/35 text-white/92 active:bg-black/55",
      ].join(" ")}
    >
      {state === "busy" ? (
        <Loader2 size={11} className="animate-spin" aria-hidden />
      ) : (
        <Heart
          size={11}
          className={state === "matched" ? "" : "text-[var(--color-accent)]"}
          fill="currentColor"
          aria-hidden
        />
      )}
      {state === "matched" ? "Matched" : state === "busy" ? "Liking" : "Like back"}
    </button>
  );
}
