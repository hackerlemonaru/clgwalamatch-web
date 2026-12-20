"use client";

import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowLeft,
  Flag,
  Loader2,
  MoreVertical,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import Link from "next/link";
import { Fragment, useEffect, useRef, useState } from "react";
import { Sheet } from "@/components/ui/sheet";
import {
  leaveAnonymousChat,
  reportAnonymousChat,
  sendAnonMessage,
} from "@/server/actions/anon";

type Message = {
  id: string;
  body: string;
  /** "me" | "them" — the server never sends a user id to this room. */
  sender: "me" | "them";
  createdAt: string;
  pending?: boolean;
};

const CLOCK = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit" });

const REPORT_REASONS = [
  { value: "harassment", label: "Harassment or threats" },
  { value: "sexual", label: "Sexual content" },
  { value: "spam", label: "Spam or a bot" },
  { value: "underage", label: "Looks under 18" },
  { value: "other", label: "Something else" },
] as const;

export function AnonRoom({
  threadId,
  meName,
  partnerMask,
  topicLabel,
  topicEmoji,
  opener,
  initialStatus,
  initialEndedByMe,
  initialMessages,
}: {
  threadId: string;
  meName: string;
  partnerMask: { name: string; hue: number; emoji: string };
  topicLabel: string;
  topicEmoji: string;
  opener: string;
  initialStatus: string;
  initialEndedByMe: boolean;
  initialMessages: Message[];
}) {
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [status, setStatus] = useState(initialStatus);
  const [endedByMe, setEndedByMe] = useState(initialEndedByMe);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [menu, setMenu] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // Read inside the poll without making the interval depend on every message.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const ended = status !== "active";

  useEffect(() => {
    scroller.current?.scrollTo({
      top: scroller.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages.length]);

  // Visible-only, single-flight sync. Stops the moment either side ends it.
  useEffect(() => {
    if (ended) return;
    let cancelled = false;
    let inFlight = false;

    const poll = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      const last = messagesRef.current.at(-1);
      const since = last && !last.pending ? last.createdAt : null;
      const afterId =
        last && !last.pending && !last.id.startsWith("temp-") ? last.id : null;
      try {
        const params = new URLSearchParams();
        if (since) params.set("since", since);
        if (afterId) params.set("afterId", afterId);
        const query = params.toString();
        const response = await fetch(
          `/api/anon/${threadId}/messages${query ? `?${query}` : ""}`,
          { cache: "no-store" },
        );
        if (!response.ok || cancelled) return;
        const payload = (await response.json()) as {
          ok: boolean;
          data?: { status: string; messages: Message[] };
        };
        if (!payload.ok || !payload.data || cancelled) return;

        setStatus(payload.data.status);
        if (payload.data.messages.length > 0) {
          setMessages((current) => {
            const known = new Set(current.map((message) => message.id));
            const fresh = payload.data!.messages.filter(
              (message) => !known.has(message.id),
            );
            return fresh.length > 0 ? [...current, ...fresh].slice(-300) : current;
          });
        }
      } catch {
        // A dropped poll on campus wifi is normal; the next tick catches up.
      } finally {
        inFlight = false;
      }
    };

    const timer = window.setInterval(() => void poll(), 4000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    void poll();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ended, threadId]);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    const body = draft.trim();
    if (!body || sending || ended) return;

    const temp: Message = {
      id: `temp-${crypto.randomUUID()}`,
      body,
      sender: "me",
      createdAt: new Date().toISOString(),
      pending: true,
    };
    setMessages((current) => [...current, temp]);
    setDraft("");
    setSending(true);

    const result = await sendAnonMessage({ threadId, body });
    setSending(false);

    if (!result.ok) {
      setMessages((current) => current.filter((message) => message.id !== temp.id));
      setNotice(result.message);
      return;
    }

    setMessages((current) =>
      current.map((message) =>
        message.id === temp.id
          ? {
              ...message,
              id: result.data.id,
              createdAt: result.data.createdAt,
              pending: false,
            }
          : message,
      ),
    );
  }

  async function end() {
    setMenu(false);
    const result = await leaveAnonymousChat({ threadId });
    if (result.ok) {
      setStatus("ended");
      setEndedByMe(true);
    }
  }

  async function report(reason: string) {
    setReporting(true);
    const result = await reportAnonymousChat({ threadId, reason });
    setReporting(false);
    setMenu(false);
    setNotice(
      result.ok
        ? "Reported. We'll review it — they were never told it was you."
        : result.message,
    );
    if (result.ok) {
      await leaveAnonymousChat({ threadId });
      setStatus("ended");
      setEndedByMe(true);
    }
  }

  return (
    <div className="flex h-[100dvh] flex-col">
      <header
        className="glass-strong relative z-20 flex items-center gap-3 border-b border-white/8 px-3 pb-3"
        style={{ paddingTop: "calc(0.6rem + var(--safe-top))" }}
      >
        <Link
          href="/chat"
          aria-label="Back to chats"
          className="tap grid size-9 place-items-center rounded-full bg-white/6"
        >
          <ArrowLeft size={18} aria-hidden />
        </Link>

        <motion.span
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ type: "spring", stiffness: 320, damping: 22 }}
          aria-hidden
          className="relative grid size-10 shrink-0 place-items-center rounded-full text-[18px] ring-2 ring-white/15"
          style={{
            background: `linear-gradient(140deg, hsl(${partnerMask.hue} 62% 32%), hsl(${
              (partnerMask.hue + 48) % 360
            } 55% 18%))`,
          }}
        >
          {partnerMask.emoji}
        </motion.span>

        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] leading-tight font-extrabold">
            {partnerMask.name}
          </p>
          <p className="text-muted truncate text-[11px]">
            {ended ? "Chat ended" : `${topicEmoji} ${topicLabel} · anonymous`}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setMenu(true)}
          aria-label="Chat options"
          className="tap grid size-9 place-items-center rounded-full bg-white/6"
        >
          <MoreVertical size={17} aria-hidden />
        </button>
      </header>

      <div ref={scroller} className="no-scrollbar flex-1 overflow-y-auto px-4 py-4">
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3 }}
          className="mx-auto mb-4 max-w-[24rem] rounded-2xl border border-white/8 bg-white/4 px-4 py-3 text-center"
        >
          <p className="flex items-center justify-center gap-1.5 text-[11px] font-bold tracking-[0.12em] text-[var(--color-accent-soft)] uppercase">
            <ShieldCheck size={12} aria-hidden /> Paired anonymously
          </p>
          <p className="text-muted mt-1 text-[12px] leading-snug">
            You&apos;re {meName}. They&apos;re {partnerMask.name}. Names and photos stay
            hidden until you both go back to matching.
          </p>
        </motion.div>

        {messages.length === 0 ? (
          <div className="mt-6 flex flex-col items-center gap-2 text-center">
            <span className="text-[34px]" aria-hidden>
              {topicEmoji}
            </span>
            <p className="text-muted max-w-[26ch] text-[13px] leading-snug">“{opener}”</p>
          </div>
        ) : null}

        <ul className="flex flex-col gap-1.5">
          <AnimatePresence initial>
            {messages.map((message, index) => {
              const mine = message.sender === "me";
              const previous = messages[index - 1];
              const newDay =
                !previous ||
                new Date(previous.createdAt).toDateString() !==
                  new Date(message.createdAt).toDateString();
              return (
                <Fragment key={message.id}>
                  {newDay ? (
                    // Full-width separator: a date inside a bubble column sits
                    // off to one side and reads like part of the message.
                    <li className="text-disabled my-2 text-center text-[10px] font-semibold tracking-wide uppercase">
                      {new Date(message.createdAt).toLocaleDateString("en-IN", {
                        weekday: "short",
                        day: "numeric",
                        month: "short",
                      })}
                    </li>
                  ) : null}
                  <motion.li
                    layout
                    initial={{ opacity: 0, y: 10, scale: 0.98 }}
                    animate={{ opacity: message.pending ? 0.6 : 1, y: 0, scale: 1 }}
                    transition={{ type: "spring", stiffness: 380, damping: 30 }}
                    className={mine ? "flex justify-end" : "flex justify-start"}
                  >
                    <div className="flex max-w-[78%] flex-col gap-1">
                      <div
                        className={[
                          "rounded-[18px] px-3.5 py-2 text-[14px] leading-snug",
                          mine
                            ? "accent-gradient rounded-br-md text-white"
                            : "rounded-bl-md border border-white/8 bg-white/7 text-[var(--color-ink)]",
                        ].join(" ")}
                      >
                        {message.body}
                      </div>
                      <span
                        className={[
                          "text-disabled text-[9.5px]",
                          mine ? "text-right" : "text-left",
                        ].join(" ")}
                      >
                        {CLOCK.format(new Date(message.createdAt))}
                      </span>
                    </div>
                  </motion.li>
                </Fragment>
              );
            })}
          </AnimatePresence>
        </ul>
      </div>

      {notice ? (
        <p className="bg-[var(--color-raised)] px-4 py-2 text-center text-[11.5px] text-[var(--color-accent-soft)]">
          {notice}
        </p>
      ) : null}

      {ended ? (
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="border-t border-white/8 px-4 pt-4"
          style={{ paddingBottom: "calc(1rem + var(--safe-bottom))" }}
        >
          <div className="flex flex-col items-center gap-1.5 text-center">
            <p className="text-[14px] font-bold">
              {endedByMe ? "You ended this chat" : "They left the chat"}
            </p>
            <p className="text-muted max-w-[32ch] text-[12px] leading-snug">
              Nothing carries over. Both of you go back to being strangers.
            </p>
          </div>
          <div className="mt-3 flex gap-2">
            <Link
              href="/chat"
              className="tap flex h-11 flex-1 items-center justify-center rounded-full border border-white/10 bg-white/5 text-[13px] font-bold"
            >
              Back to chats
            </Link>
            <Link
              href="/anon"
              className="accent-gradient text-canvas tap flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full text-[13px] font-bold"
            >
              <Sparkles size={14} aria-hidden /> New chat
            </Link>
          </div>
        </motion.div>
      ) : (
        <form
          onSubmit={send}
          className="glass-strong flex items-end gap-2 border-t border-white/8 px-3 pt-2"
          style={{ paddingBottom: "calc(0.6rem + var(--safe-bottom))" }}
        >
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value.slice(0, 1000))}
            placeholder="Say something…"
            aria-label="Message"
            className="mb-0.5 h-11 min-w-0 flex-1 rounded-full border border-white/8 bg-white/6 px-4 text-[15px] placeholder:text-[var(--color-disabled)] focus:border-[var(--color-accent)]/50 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!draft.trim() || sending}
            aria-label="Send"
            className="accent-gradient text-canvas tap grid size-11 shrink-0 place-items-center rounded-full disabled:opacity-40"
          >
            {sending ? (
              <Loader2 size={17} className="animate-spin" aria-hidden />
            ) : (
              <Send size={17} aria-hidden />
            )}
          </button>
        </form>
      )}

      <Sheet open={menu} onClose={() => setMenu(false)} title="Anonymous chat">
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={() => void end()}
            className="flex h-12 items-center gap-3 rounded-2xl border border-white/8 bg-white/4 px-4 text-left text-[14px] font-semibold"
          >
            <X size={16} aria-hidden /> End chat for both
          </button>

          <p className="text-muted mt-1 px-1 text-[11px] font-bold tracking-[0.12em] uppercase">
            Report
          </p>
          <div className="flex flex-col gap-1.5">
            {REPORT_REASONS.map((reason) => (
              <button
                key={reason.value}
                type="button"
                disabled={reporting}
                onClick={() => void report(reason.value)}
                className="flex h-11 items-center gap-3 rounded-2xl px-4 text-left text-[13.5px] text-[var(--color-ink)]/90 active:bg-white/6 disabled:opacity-50"
              >
                <Flag size={14} className="text-[var(--color-danger)]" aria-hidden />
                {reason.label}
              </button>
            ))}
          </div>
          <p className="text-disabled px-1 text-[11px] leading-snug">
            Reporting also ends the chat. We attach the messages so moderation has
            context; they are never told who reported.
          </p>
        </div>
      </Sheet>
    </div>
  );
}
