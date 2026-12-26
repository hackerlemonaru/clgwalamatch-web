"use client";

import { Phone, PhoneOff, Video } from "lucide-react";
import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtimeHint } from "@/lib/chatmesh/realtime/client";
import type { RealtimeClientConfig } from "@/lib/chatmesh/realtime/client-types";
import { CallScreen, type CallViewData } from "./call-screen";

type Pending = {
  id: string;
  kind: "voice" | "video";
  partner: { userId: string; name: string; photo: string | null };
};

/**
 * The ringer, mounted once in the signed-in shell.
 *
 * A call has to reach you outside the chat it belongs to, so this listens on
 * the user's realtime channel (any connected provider) for an instant ring
 * hint, with a slow poll as the fallback while realtime is connected and the
 * original 4 s poll when it is not. It never polls while a call is already
 * open, and it stops while the tab is hidden.
 */
export function CallRinger({ realtime }: { realtime?: RealtimeClientConfig | null }) {
  const [incoming, setIncoming] = useState<Pending | null>(null);
  const [active, setActive] = useState<CallViewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef(false);
  activeRef.current = Boolean(active);

  const poll = useCallback(async () => {
    if (activeRef.current || document.visibilityState === "hidden") return;
    try {
      const response = await fetch("/api/calls/pending", { cache: "no-store" });
      if (!response.ok) return;
      const payload = (await response.json()) as {
        ok: boolean;
        data?: { call: Pending | null };
      };
      const call = payload.data?.call ?? null;
      setIncoming((current) => (current?.id === call?.id ? current : call));
    } catch {
      // Offline is not an error state for a ring.
    }
  }, []);

  const realtimeStatus = useRealtimeHint(
    realtime ?? null,
    useCallback(() => {
      void poll();
    }, [poll]),
  );

  useEffect(() => {
    const timer = window.setInterval(
      () => void poll(),
      realtimeStatus === "connected" ? 30_000 : 4000,
    );
    const onVisible = () => void poll();
    document.addEventListener("visibilitychange", onVisible);
    void poll();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll, realtimeStatus]);

  async function answer(call: Pending) {
    setError(null);
    try {
      const response = await fetch(`/api/calls/${call.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "accept" }),
      });
      const payload = (await response.json()) as {
        ok: boolean;
        data?: CallViewData;
        message?: string;
      };
      if (!payload.ok || !payload.data?.token) {
        setIncoming(null);
        setError(payload.message ?? "That call is no longer available.");
        return;
      }
      setIncoming(null);
      setActive(payload.data);
    } catch {
      setIncoming(null);
      setError("Couldn’t answer. Try again.");
    }
  }

  async function decline(call: Pending) {
    setIncoming(null);
    void fetch(`/api/calls/${call.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "decline" }),
    }).catch(() => undefined);
  }

  if (active) {
    return (
      <CallScreen
        call={active}
        onClose={(reason) => {
          setActive(null);
          if (reason) setError(reason);
          void poll();
        }}
      />
    );
  }

  if (!incoming) {
    return error ? (
      <div
        role="status"
        className="fixed inset-x-3 bottom-[calc(var(--tabbar-height)+1rem)] z-[70] mx-auto max-w-[400px] rounded-2xl bg-[#1b1c1f] px-4 py-2.5 text-center text-[12px] text-white/80 shadow-lg"
      >
        {error}
        <button
          type="button"
          onClick={() => setError(null)}
          className="ml-2 text-[11px] font-bold text-[#ff8f93] underline"
        >
          Dismiss
        </button>
      </div>
    ) : null;
  }

  return (
    <div
      className="fixed inset-0 z-[80] mx-auto flex w-full max-w-[430px] flex-col items-center justify-between bg-[#0b0c0e] px-6 text-white"
      role="dialog"
      aria-modal="true"
      aria-label={`Incoming ${incoming.kind} call from ${incoming.partner.name}`}
      style={{
        paddingTop: "calc(4rem + var(--safe-top))",
        paddingBottom: "calc(3rem + var(--safe-bottom))",
      }}
    >
      <div className="flex flex-col items-center gap-4 text-center">
        <span className="rounded-full bg-white/10 px-3 py-1 text-[10.5px] font-bold tracking-[0.14em] uppercase">
          Incoming {incoming.kind} call
        </span>
        <span className="relative size-28 overflow-hidden rounded-full bg-white/8 ring-2 ring-white/15">
          {incoming.partner.photo ? (
            <Image
              src={incoming.partner.photo}
              alt=""
              fill
              sizes="112px"
              className="object-cover"
            />
          ) : null}
        </span>
        <p className="text-xl font-extrabold">{incoming.partner.name}</p>
      </div>

      <div className="flex w-full items-center justify-around">
        <button
          type="button"
          onClick={() => void decline(incoming)}
          className="flex flex-col items-center gap-2 text-[11.5px] text-white/70"
        >
          <span className="grid size-16 place-items-center rounded-full bg-[#e5484d] text-white active:scale-95">
            <PhoneOff size={24} aria-hidden />
          </span>
          Decline
        </button>
        <button
          type="button"
          onClick={() => void answer(incoming)}
          className="flex flex-col items-center gap-2 text-[11.5px] text-white/70"
        >
          <span className="grid size-16 place-items-center rounded-full bg-[#2fbf71] text-white active:scale-95">
            {incoming.kind === "video" ? (
              <Video size={24} aria-hidden />
            ) : (
              <Phone size={24} aria-hidden />
            )}
          </span>
          Answer
        </button>
      </div>
    </div>
  );
}
