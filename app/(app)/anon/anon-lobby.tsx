"use client";

import { AnimatePresence, motion } from "framer-motion";
import { ArrowLeft, Loader2, ShieldCheck, Sparkles, Timer, Users, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ANON_TOPICS, type AnonTopic } from "@/lib/anon/meta";
import {
  cancelAnonymousSearch,
  pollAnonymousStatus,
  startAnonymousChat,
} from "@/server/actions/anon";

/**
 * Anonymous lobby.
 *
 * The wait is the whole experience, so it is designed rather than hidden: a
 * breathing mask, the elapsed seconds, the topic you'll open with, and a way
 * out that never feels like cancelling a subscription.
 */
export function AnonLobby({ justEnded }: { justEnded: boolean }) {
  const router = useRouter();
  const [topic, setTopic] = useState<AnonTopic>("anything");
  const [phase, setPhase] = useState<"idle" | "searching" | "error">("idle");
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (phase !== "searching") return;
    const started = Date.now();
    const tick = window.setInterval(() => {
      setSeconds(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(tick);
  }, [phase]);

  useEffect(() => {
    if (phase !== "searching") return;
    let inFlight = false;
    let elapsed = 0;

    const poll = async () => {
      // Hidden tabs do not poll; a single request is in flight at a time.
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      try {
        const result = await pollAnonymousStatus();
        if (!result.ok) return;
        if (result.data.status === "matched" && result.data.threadId) {
          stopPolling();
          router.push(`/anon/${result.data.threadId}`);
          return;
        }
        if (result.data.status === "idle" && elapsed > 20) {
          // The queue row expired or the server says we are not queued.
          stopPolling();
          setPhase("idle");
        }
      } finally {
        inFlight = false;
      }
    };

    pollRef.current = window.setInterval(() => {
      elapsed += 1;
      void poll();
    }, 4000);
    return stopPolling;
  }, [phase, router, stopPolling]);

  useEffect(() => stopPolling, [stopPolling]);

  async function start() {
    setError(null);
    setPhase("searching");
    setSeconds(0);
    const result = await startAnonymousChat({ topic });
    if (!result.ok) {
      setPhase("error");
      setError(result.message);
      return;
    }
    if (result.data.status === "matched") {
      router.push(`/anon/${result.data.threadId}`);
      return;
    }
    if (result.data.status === "already") {
      router.push(`/anon/${result.data.threadId}`);
    }
  }

  async function cancel() {
    stopPolling();
    setPhase("idle");
    await cancelAnonymousSearch();
  }

  return (
    <div className="pt-safe flex flex-col gap-5 px-4 pb-8">
      <header className="flex items-center gap-3 px-1">
        <Link
          href="/chat"
          aria-label="Back to chats"
          className="tap grid size-10 place-items-center rounded-full border border-white/10 bg-white/5"
        >
          <ArrowLeft size={19} aria-hidden />
        </Link>
        <div>
          <p className="text-accent text-[10px] font-bold tracking-[0.16em] uppercase">
            No names · no photos
          </p>
          <h1 className="text-xl">Anonymous chat</h1>
        </div>
      </header>

      {/* The hero is the waiting room: mask, orbit, and a state line. */}
      <section className="aurora relative overflow-hidden rounded-[28px] border border-white/10 px-5 pt-8 pb-6">
        <div className="relative mx-auto grid size-[184px] place-items-center">
          <motion.span
            aria-hidden
            animate={
              phase === "searching"
                ? { scale: [1, 1.5], opacity: [0.5, 0] }
                : { opacity: 0 }
            }
            transition={{ duration: 2, repeat: Infinity, ease: "easeOut" }}
            className="bg-accent/40 absolute inset-0 rounded-full"
          />
          <motion.span
            aria-hidden
            animate={
              phase === "searching"
                ? { scale: [1, 1.9], opacity: [0.35, 0] }
                : { opacity: 0 }
            }
            transition={{ duration: 2, repeat: Infinity, ease: "easeOut", delay: 0.6 }}
            className="bg-accent/25 absolute inset-0 rounded-full"
          />
          <motion.div
            animate={phase === "searching" ? { scale: [1, 1.04, 1] } : { scale: 1 }}
            transition={{ duration: 2.4, repeat: Infinity, ease: "easeInOut" }}
            className="glass-strong relative grid size-[132px] place-items-center rounded-full border border-white/15"
          >
            <span className="text-[46px]" aria-hidden>
              {phase === "searching" ? "🫧" : "🎭"}
            </span>
          </motion.div>
        </div>

        <div className="relative mt-5 text-center">
          <AnimatePresence mode="wait">
            <motion.div
              key={phase}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.22 }}
            >
              <p className="text-[17px] font-extrabold">
                {phase === "searching"
                  ? "Looking for someone…"
                  : "Meet a stranger from campus"}
              </p>
              <p className="text-muted mx-auto mt-1 max-w-[30ch] text-[12.5px] leading-snug">
                {phase === "searching"
                  ? seconds < 8
                    ? "Pairing by who's been waiting longest."
                    : `${seconds}s — someone usually shows up in under a minute.`
                  : "Matched with a random verified student. You both see a mask, never a name."}
              </p>
            </motion.div>
          </AnimatePresence>
        </div>

        <div className="relative mt-5">
          {phase === "searching" ? (
            <button
              type="button"
              onClick={() => void cancel()}
              className="tap flex h-12 w-full items-center justify-center gap-2 rounded-full border border-white/15 bg-black/25 text-[14px] font-bold text-white backdrop-blur"
            >
              <X size={16} aria-hidden /> Stop searching
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void start()}
              className="accent-gradient text-canvas tap flex h-13 w-full items-center justify-center gap-2 rounded-full text-[15px] font-bold shadow-[0_18px_40px_-18px_rgba(255,77,109,0.9)]"
            >
              <Sparkles size={17} aria-hidden /> Find someone
            </button>
          )}
        </div>

        {error ? (
          <p
            role="alert"
            className="relative mt-3 text-center text-[12px] text-[var(--color-danger)]"
          >
            {error}
          </p>
        ) : null}
        {justEnded && phase === "idle" ? (
          <p className="relative mt-3 text-center text-[12px] text-[var(--color-muted)]">
            That chat ended. Start a fresh one whenever you like.
          </p>
        ) : null}
      </section>

      <section className="flex flex-col gap-2.5">
        <div className="flex items-baseline justify-between px-1">
          <h2 className="text-muted text-[11px] font-bold tracking-[0.14em] uppercase">
            Open with
          </h2>
          <span className="text-disabled text-[10.5px]">You can change it anytime</span>
        </div>
        <div className="grid grid-cols-3 gap-2">
          {ANON_TOPICS.map((option) => {
            const active = topic === option.value;
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => setTopic(option.value)}
                aria-pressed={active}
                className={[
                  "tap flex flex-col items-start gap-1.5 rounded-[18px] border px-3 py-2.5 text-left",
                  active
                    ? "border-[var(--color-accent)]/45 bg-[var(--color-accent)]/12"
                    : "border-white/8 bg-white/4",
                ].join(" ")}
              >
                <span className="text-[17px]" aria-hidden>
                  {option.emoji}
                </span>
                <span
                  className={[
                    "text-[11.5px] leading-tight font-bold",
                    active
                      ? "text-[var(--color-accent-soft)]"
                      : "text-[var(--color-ink)]/85",
                  ].join(" ")}
                >
                  {option.label}
                </span>
              </button>
            );
          })}
        </div>
        <p className="text-muted px-1 text-[12px] leading-snug">
          “{ANON_TOPICS.find((option) => option.value === topic)?.opener}”
        </p>
      </section>

      <section className="card flex flex-col gap-3 p-4">
        <h2 className="flex items-center gap-1.5 text-[13px] font-bold">
          <ShieldCheck size={15} className="text-[var(--color-success)]" aria-hidden />
          How this stays safe
        </h2>
        <Rule
          icon={<Users size={13} aria-hidden />}
          text="Only verified students in your metro can be paired."
        />
        <Rule
          icon={<Timer size={13} aria-hidden />}
          text="Every chat ends on its own after 12 hours."
        />
        <Rule
          icon={<X size={13} aria-hidden />}
          text="Either person can end it for both, in one tap. The other side sees “chat ended”, never who."
        />
        <p className="text-disabled border-t border-white/6 pt-3 text-[11px] leading-relaxed">
          Don&apos;t share your number, hostel room or socials. Reports from inside the
          chat go to moderation with the messages attached — the other person is never
          told.
        </p>
      </section>

      {phase === "searching" ? (
        <div className="text-disabled flex items-center justify-center gap-2 text-[11px]">
          <Loader2 size={12} className="animate-spin" aria-hidden /> Keep this screen open
        </div>
      ) : null}
    </div>
  );
}

function Rule({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="flex items-start gap-2.5">
      <span className="text-accent mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-white/6">
        {icon}
      </span>
      <p className="text-muted text-[12px] leading-snug">{text}</p>
    </div>
  );
}
