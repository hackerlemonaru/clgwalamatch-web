"use client";

import { ArrowLeft, Flag, MoreVertical, Send, ShieldOff, UserX } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { SafetySheet } from "@/components/app/safety-sheet";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/sheet";
import { firstName } from "@/lib/text";
import { markConversationRead, sendMessage, unmatch } from "@/server/actions/chat";

type Message = {
  id: string;
  body: string;
  sender: string;
  createdAt: string;
  readAt?: string | null;
  pending?: boolean;
};

type Partner = {
  userId: string;
  name: string;
  age: number;
  photo: string | null;
  collegeName: string | null;
  branch: string | null;
  year: number | null;
};

export function Thread({
  matchId,
  meId,
  partner,
  initialMessages,
}: {
  matchId: string;
  meId: string;
  partner: Partner;
  initialMessages: Message[];
}) {
  const router = useRouter();
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [text, setText] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const lastStamp = useRef<string | null>(initialMessages.at(-1)?.createdAt ?? null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  // Chat v1: poll every 2s for messages newer than the newest one we hold.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    const tick = async () => {
      try {
        const query = lastStamp.current
          ? `?since=${encodeURIComponent(lastStamp.current)}`
          : "";
        const response = await fetch(`/api/matches/${matchId}/messages${query}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok || cancelled) return;

        const payload = (await response.json()) as {
          ok: boolean;
          data?: { messages: Message[] };
        };
        const incoming = payload.data?.messages ?? [];
        if (incoming.length === 0) return;

        setMessages((current) => {
          const known = new Set(current.map((message) => message.id));
          const fresh = incoming.filter((message) => !known.has(message.id));
          if (fresh.length === 0) return current;
          return [...current, ...fresh].sort(
            (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
          );
        });

        const newest = incoming.at(-1)?.createdAt;
        if (newest) lastStamp.current = newest;
        if (incoming.some((message) => message.sender !== meId)) {
          void markConversationRead({ matchId });
        }
      } catch {
        // Offline is not an error screen. The next tick retries.
      }
    };

    const timer = window.setInterval(() => void tick(), 2000);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [matchId, meId]);

  const submit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      const body = text.trim();
      if (!body) return;

      const temp: Message = {
        id: `temp-${crypto.randomUUID()}`,
        body,
        sender: meId,
        createdAt: new Date().toISOString(),
        pending: true,
      };

      setText("");
      setMessages((current) => [...current, temp]);

      const result = await sendMessage({
        matchId,
        body,
        idempotencyKey: crypto.randomUUID(),
      });

      if (!result.ok) {
        setMessages((current) =>
          current.map((message) =>
            message.id === temp.id ? { ...message, pending: false } : message,
          ),
        );
        setNotice(result.message);
        return;
      }

      const sent: Message = { ...result.data, readAt: null };
      setMessages((current) =>
        current.map((message) => (message.id === temp.id ? sent : message)),
      );
      lastStamp.current = sent.createdAt;
      router.refresh();
    },
    [matchId, meId, router, text],
  );

  async function handleUnmatch() {
    setMenuOpen(false);
    const result = await unmatch({ matchId });
    if (!result.ok) {
      setNotice(result.message);
      return;
    }
    router.replace("/chat");
  }

  return (
    <div className="fixed inset-x-0 top-0 bottom-[calc(var(--tabbar-height)+var(--safe-bottom))] z-30 mx-auto flex w-full max-w-[430px] flex-col bg-[var(--color-canvas)]">
      <header
        className="border-line flex items-center gap-2 border-b px-3 pb-2"
        style={{ paddingTop: "calc(0.75rem + var(--safe-top))" }}
      >
        <Link
          href="/chat"
          aria-label="Back to chats"
          className="text-muted grid size-9 place-items-center rounded-full"
        >
          <ArrowLeft size={20} aria-hidden />
        </Link>
        <span className="relative size-10 shrink-0 overflow-hidden rounded-full bg-[var(--color-raised)]">
          {partner.photo ? (
            <Image
              src={partner.photo}
              alt={partner.name}
              fill
              sizes="40px"
              className="object-cover"
            />
          ) : null}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{partner.name}</p>
          <p className="text-muted truncate text-xs">
            {[
              partner.year ? `Year ${partner.year}` : null,
              partner.branch,
              partner.collegeName,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setMenuOpen(true)}
          aria-label="Chat options"
          className="text-muted grid size-9 place-items-center rounded-full"
        >
          <MoreVertical size={20} aria-hidden />
        </button>
      </header>

      {notice ? (
        <p role="alert" className="bg-danger/10 text-danger px-4 py-2 text-xs">
          {notice}
        </p>
      ) : null}

      <div className="flex flex-1 flex-col gap-2 overflow-y-auto px-4 py-4">
        <div className="mb-2 flex flex-col items-center gap-2 rounded-2xl bg-[var(--color-surface)] px-4 py-5 text-center">
          <span className="relative size-20 overflow-hidden rounded-full bg-[var(--color-raised)]">
            {partner.photo ? (
              <Image
                src={partner.photo}
                alt={partner.name}
                fill
                sizes="80px"
                className="object-cover"
              />
            ) : null}
          </span>
          <p className="font-semibold">You matched with {firstName(partner.name)} 🎉</p>
          <p className="text-muted max-w-[30ch] text-xs">
            Both of you said yes. Say something better than &quot;hey&quot;.
          </p>
        </div>

        {messages.map((message) => {
          const mine = message.sender === meId;
          return (
            <div
              key={message.id}
              className={mine ? "flex justify-end" : "flex justify-start"}
            >
              <p
                className={[
                  "max-w-[78%] rounded-2xl px-3.5 py-2 text-[15px] whitespace-pre-wrap",
                  mine
                    ? "bg-accent text-canvas rounded-br-md"
                    : "rounded-bl-md bg-[var(--color-surface)] text-[var(--color-ink)]",
                  message.pending ? "opacity-70" : "",
                ].join(" ")}
              >
                {message.body}
              </p>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={submit}
        className="border-line flex items-end gap-2 border-t px-3 py-2"
        style={{ paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom, 0px))" }}
      >
        <label htmlFor="composer" className="sr-only">
          Message
        </label>
        <textarea
          id="composer"
          value={text}
          onChange={(event) => setText(event.target.value.slice(0, 2000))}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit(event);
            }
          }}
          rows={1}
          placeholder="Message…"
          className="bg-surface focus:border-accent max-h-28 min-h-11 flex-1 resize-none rounded-2xl border border-transparent px-4 py-3 text-base focus:outline-none"
        />
        <button
          type="submit"
          disabled={text.trim().length === 0}
          aria-label="Send message"
          className="bg-accent text-canvas grid size-11 shrink-0 place-items-center rounded-full disabled:opacity-40"
        >
          <Send size={18} aria-hidden />
        </button>
      </form>

      <Sheet open={menuOpen} onClose={() => setMenuOpen(false)} title="Chat options">
        <div className="flex flex-col gap-2 pb-2">
          <Button
            variant="ghost"
            fullWidth
            onClick={() => {
              setMenuOpen(false);
              setSafetyOpen(true);
            }}
          >
            <Flag size={18} aria-hidden /> Report {firstName(partner.name)}
          </Button>
          <Button variant="ghost" fullWidth onClick={handleUnmatch}>
            <UserX size={18} aria-hidden /> Unmatch
          </Button>
          <p className="text-disabled px-1 text-xs">
            <ShieldOff size={12} className="mr-1 inline" aria-hidden />
            Unmatching deletes this conversation for both of you.
          </p>
        </div>
      </Sheet>

      <SafetySheet
        open={safetyOpen}
        onClose={() => setSafetyOpen(false)}
        targetId={partner.userId}
        targetName={partner.name}
        onDone={() => router.replace("/chat")}
      />
    </div>
  );
}
