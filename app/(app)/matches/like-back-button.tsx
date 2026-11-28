"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { likeUser } from "@/server/actions/discovery";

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
      className="bg-accent text-canvas h-9 rounded-full text-xs font-semibold disabled:opacity-70"
    >
      {state === "matched"
        ? "Matched! 🎉"
        : state === "busy"
          ? "Liking…"
          : `Like ${name} back`}
    </button>
  );
}
