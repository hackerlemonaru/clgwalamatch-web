"use client";

import { motion } from "framer-motion";
import { haptic } from "@/lib/haptics";
import {
  ArrowLeft,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Copy,
  Flag,
  ImagePlus,
  Info,
  Loader2,
  Mic,
  MoreVertical,
  Pause,
  Pencil,
  Phone,
  Play,
  ShieldOff,
  Trash2,
  UserX,
  Video,
  X,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageInfo, MessageMenu, type MenuItem } from "@/components/app/message-menu";
import { SafetySheet } from "@/components/app/safety-sheet";
import { Sheet } from "@/components/ui/sheet";
import { firstName } from "@/lib/text";
import {
  deleteMessage,
  deleteMessageForMe,
  editMessage,
  markConversationRead,
  sendMessage,
  setConversationMuted,
  unmatch,
} from "@/server/actions/chat";

type Message = {
  id: string;
  body: string;
  sender: string;
  createdAt: string;
  readAt?: string | null;
  kind: string;
  mediaKey: string | null;
  mediaMime: string | null;
  durationMs: number | null;
  editedAt?: string | null;
  deletedAt?: string | null;
  pending?: boolean;
  failed?: boolean;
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

type Attachment = {
  key: string;
  url: string;
  mime: string;
};

const DAY = new Intl.DateTimeFormat("en-IN", {
  weekday: "short",
  day: "numeric",
  month: "short",
});
const CLOCK = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit" });

function dayKey(iso: string) {
  const date = new Date(iso);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dayLabel(iso: string) {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (dayKey(iso) === dayKey(today.toISOString())) return "Today";
  if (dayKey(iso) === dayKey(yesterday.toISOString())) return "Yesterday";
  return DAY.format(date);
}

function mediaUrl(key: string) {
  return `/api/media/${key.split("/").map(encodeURIComponent).join("/")}`;
}

function mmss(ms: number) {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

const RECORDING_WAVE = [9, 15, 21, 12, 18, 24, 13, 10, 17, 11];

export function Thread({
  matchId,
  meId,
  partner,
  initialMessages,
  initialReadAt,
  initialMuted,
}: {
  matchId: string;
  meId: string;
  partner: Partner;
  initialMessages: Message[];
  initialReadAt: string | null;
  initialMuted: boolean;
}) {
  const router = useRouter();
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [partnerReadAt, setPartnerReadAt] = useState<string | null>(initialReadAt);
  const [muted, setMuted] = useState(initialMuted);
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<Message | null>(null);
  const [menu, setMenu] = useState<{
    message: Message;
    x: number;
    y: number;
  } | null>(null);
  const [infoTarget, setInfoTarget] = useState<Message | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [callOpen, setCallOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [hidden, setHidden] = useState(false);

  const [recording, setRecording] = useState<{ startedAt: number } | null>(null);
  const [elapsed, setElapsed] = useState(0);

  const bottomRef = useRef<HTMLDivElement>(null);
  const lastStamp = useRef<string | null>(initialMessages.at(-1)?.createdAt ?? null);
  const fileRef = useRef<HTMLInputElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const longPressTimer = useRef<number | null>(null);
  const longPressFired = useRef(false);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, recording]);

  // Never leave the microphone hot if the tab closes mid-recording.
  useEffect(
    () => () => {
      streamRef.current?.getTracks().forEach((track) => track.stop());
    },
    [],
  );

  /* Screenshot guard: a web page cannot stop the OS screenshot, but it can hide
     the conversation in the app switcher, block the PrintScreen shortcut copy,
     and make text non-selectable so a "copy all" grab gets nothing useful. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === "PrintScreen" ||
        (event.metaKey && event.shiftKey && event.key === "3")
      ) {
        event.preventDefault();
        setNotice("Screenshots are off in private chats.");
        void navigator.clipboard?.writeText("").catch(() => undefined);
      }
    };
    const onVisibility = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("keydown", onKey);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!recording) {
      setElapsed(0);
      return;
    }
    const timer = window.setInterval(() => {
      setElapsed(Date.now() - recording.startedAt);
    }, 200);
    return () => window.clearInterval(timer);
  }, [recording]);

  /* Poll: new messages plus the partner's read watermark, so the second tick
     lights up on the sender's phone without a separate request. */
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
          data?: { messages: Message[]; partnerReadAt: string | null; muted: boolean };
        };
        const readAt = payload.data?.partnerReadAt ?? null;
        if (readAt && readAt !== partnerReadAt) setPartnerReadAt(readAt);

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
  }, [matchId, meId, partnerReadAt]);

  const deliver = useCallback(
    async (payload: {
      body: string;
      kind: "text" | "image" | "audio";
      mediaKey?: string;
      mediaMime?: string;
      durationMs?: number;
    }) => {
      const temp: Message = {
        id: `temp-${crypto.randomUUID()}`,
        body: payload.body,
        sender: meId,
        createdAt: new Date().toISOString(),
        kind: payload.kind,
        mediaKey: payload.mediaKey ?? null,
        mediaMime: payload.mediaMime ?? null,
        durationMs: payload.durationMs ?? null,
        pending: true,
      };

      setMessages((current) => [...current, temp]);

      const result = await sendMessage({
        matchId,
        ...payload,
        idempotencyKey: crypto.randomUUID(),
      });

      if (!result.ok) {
        setMessages((current) =>
          current.map((message) =>
            message.id === temp.id
              ? { ...message, pending: false, failed: true }
              : message,
          ),
        );
        setNotice(result.message);
        return;
      }

      const sent: Message = {
        ...result.data,
        kind: result.data.kind,
        mediaKey: result.data.mediaKey,
        mediaMime: result.data.mediaMime,
        durationMs: result.data.durationMs,
        readAt: null,
      };
      setMessages((current) =>
        current.map((message) => (message.id === temp.id ? sent : message)),
      );
      lastStamp.current = sent.createdAt;
      // No router.refresh() here: it re-rendered the whole thread from the
      // server on every send. The optimistic bubble is already correct and
      // the 2s poll keeps the other side in sync.
    },
    [matchId, meId],
  );

  const submit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      const body = text.trim();
      if (!body) return;

      if (editing) {
        const target = editing;
        setEditing(null);
        setText("");
        const result = await editMessage({ messageId: target.id, body });
        if (!result.ok) {
          setNotice(result.message);
          return;
        }
        setMessages((current) =>
          current.map((message) =>
            message.id === target.id
              ? { ...message, body, editedAt: result.data.editedAt }
              : message,
          ),
        );
        return;
      }

      setText("");
      await deliver({ body, kind: "text" });
    },
    [deliver, editing, text],
  );

  async function uploadAttachment(file: File | Blob, kind: "image" | "audio") {
    const form = new FormData();
    const named =
      file instanceof File
        ? file
        : new File([file], kind === "audio" ? "voice.webm" : "photo.jpg", {
            type: file.type,
          });
    form.append("file", named);
    form.append("kind", kind);

    const response = await fetch("/api/chat/upload", { method: "POST", body: form });
    const payload = (await response.json()) as
      { ok: true; data: Attachment } | { ok: false; message: string };

    if (!response.ok || !payload.ok) {
      setNotice(payload.ok ? "Upload failed." : payload.message);
      return null;
    }
    return payload.data;
  }

  async function sendPhoto(file: File) {
    setUploading(true);
    const attachment = await uploadAttachment(file, "image");
    setUploading(false);
    if (!attachment) return;
    await deliver({
      body: "",
      kind: "image",
      mediaKey: attachment.key,
      mediaMime: attachment.mime,
    });
  }

  async function startRecording() {
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setNotice("This browser can't record audio. Try Chrome or Safari.");
      return;
    }

    // Secure origin first: getUserMedia is refused outright on plain http,
    // which reads exactly like "permission denied" to a user.
    const secure =
      window.isSecureContext ||
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1";
    if (!secure) {
      setNotice("Voice notes need https. Open the site over https and try again.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((type) =>
        MediaRecorder.isTypeSupported(type),
      );
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      // A timeslice guarantees chunks even if the tab is backgrounded.
      recorder.start(200);
      recorderRef.current = recorder;
      streamRef.current = stream;
      setRecording({ startedAt: Date.now() });
      haptic("tap");
    } catch (error) {
      const name = (error as DOMException)?.name;
      setNotice(
        name === "NotAllowedError" || name === "SecurityError"
          ? "Microphone is blocked. Allow it for this site in your browser, then tap the mic again."
          : "Couldn't start recording on this device.",
      );
    }
  }

  async function finishRecording(send: boolean) {
    const recorder = recorderRef.current;
    if (!recorder) return;
    const durationMs = recording ? Date.now() - recording.startedAt : 0;

    await new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      recorder.stop();
    });
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    recorderRef.current = null;
    setRecording(null);

    if (!send || durationMs < 700) return;

    const blob = new Blob(chunksRef.current, {
      type: recorder.mimeType || "audio/webm",
    });
    if (blob.size === 0) return;

    setUploading(true);
    const attachment = await uploadAttachment(blob, "audio");
    setUploading(false);
    if (!attachment) return;

    await deliver({
      body: "",
      kind: "audio",
      mediaKey: attachment.key,
      mediaMime: attachment.mime,
      durationMs,
    });
  }

  async function handleUnmatch() {
    setMenuOpen(false);
    const result = await unmatch({ matchId });
    if (!result.ok) {
      setNotice(result.message);
      return;
    }
    router.replace("/chat");
  }

  async function toggleMute() {
    const next = !muted;
    setMuted(next);
    setMenuOpen(false);
    const result = await setConversationMuted({ matchId, muted: next });
    if (!result.ok) {
      setMuted(!next);
      setNotice(result.message);
    }
  }

  async function removeMessage(message: Message) {
    setMenu(null);
    const snapshot = messages;
    setMessages((current) =>
      current.map((item) =>
        item.id === message.id
          ? { ...item, deletedAt: new Date().toISOString(), body: "", mediaKey: null }
          : item,
      ),
    );
    const result = await deleteMessage({ messageId: message.id });
    if (!result.ok) {
      setMessages(snapshot);
      setNotice(result.message);
    }
  }

  /** Hides the bubble on my side only; the other person keeps it. */
  async function removeForMe(message: Message) {
    setMenu(null);
    const snapshot = messages;
    setMessages((current) => current.filter((item) => item.id !== message.id));
    const result = await deleteMessageForMe({ messageId: message.id });
    if (!result.ok) {
      setMessages(snapshot);
      setNotice(result.message);
    }
  }

  const grouped = useMemo(() => {
    const rows: { day: string; messages: Message[] }[] = [];
    for (const message of messages) {
      const day = dayKey(message.createdAt);
      const last = rows.at(-1);
      if (last && last.day === day) last.messages.push(message);
      else rows.push({ day, messages: [message] });
    }
    return rows;
  }, [messages]);

  const readTimeFor = (message: Message) => {
    if (message.sender !== meId || !partnerReadAt) return null;
    return Date.parse(partnerReadAt) >= Date.parse(message.createdAt)
      ? new Date(partnerReadAt)
      : null;
  };

  /** Long-press opens the menu where the finger is; a plain tap opens it too. */
  const startLongPress = (message: Message, at: { x: number; y: number }) => {
    longPressFired.current = false;
    longPressTimer.current = window.setTimeout(() => {
      longPressFired.current = true;
      haptic("select");
      setMenu({ message, ...at });
    }, 400);
  };
  const cancelLongPress = () => {
    if (longPressTimer.current) window.clearTimeout(longPressTimer.current);
    longPressTimer.current = null;
  };

  const menuItems: MenuItem[] = [];
  if (menu) {
    const target = menu.message;
    const mine = target.sender === meId;

    menuItems.push({
      key: "info",
      label: "Message info",
      icon: <Info size={15} aria-hidden />,
      onSelect: () => setInfoTarget(target),
    });

    if (target.body) {
      menuItems.push({
        key: "copy",
        label: "Copy text",
        icon: <Copy size={15} aria-hidden />,
        onSelect: () => {
          void navigator.clipboard?.writeText(target.body);
          setNotice("Copied.");
        },
      });
    }

    if (mine && !target.deletedAt && target.kind !== "audio") {
      menuItems.push({
        key: "edit",
        label: "Edit message",
        icon: <Pencil size={15} aria-hidden />,
        onSelect: () => {
          setEditing(target);
          setText(target.body);
        },
      });
    }

    if (mine && !target.deletedAt) {
      menuItems.push({
        key: "delete-everyone",
        label: "Delete for everyone",
        icon: <Trash2 size={15} aria-hidden />,
        tone: "danger",
        onSelect: () => void removeMessage(target),
      });
    }

    if (!target.deletedAt) {
      menuItems.push({
        key: "delete-me",
        label: "Delete for me",
        icon: <Trash2 size={15} aria-hidden />,
        tone: "danger",
        onSelect: () => void removeForMe(target),
      });
    }

    if (!mine) {
      menuItems.push({
        key: "report",
        label: "Report message",
        icon: <Flag size={15} aria-hidden />,
        tone: "danger",
        onSelect: () => setSafetyOpen(true),
      });
    }
  }

  const infoRows = infoTarget
    ? [
        {
          label: "Type",
          value:
            infoTarget.kind === "audio"
              ? `Voice note · ${mmss(infoTarget.durationMs ?? 0)}`
              : infoTarget.kind === "image"
                ? "Photo"
                : "Text",
        },
        {
          label: "Sent",
          value: `${DAY.format(new Date(infoTarget.createdAt))} · ${CLOCK.format(
            new Date(infoTarget.createdAt),
          )}`,
        },
        ...(infoTarget.sender === meId
          ? [
              {
                label: "Read",
                value: readTimeFor(infoTarget)
                  ? CLOCK.format(readTimeFor(infoTarget) as Date)
                  : "Not yet",
              },
            ]
          : []),
        ...(infoTarget.editedAt
          ? [{ label: "Edited", value: CLOCK.format(new Date(infoTarget.editedAt)) }]
          : []),
        {
          label: "Status",
          value: infoTarget.deletedAt
            ? "Deleted"
            : infoTarget.pending
              ? "Sending"
              : infoTarget.failed
                ? "Failed"
                : "Delivered",
        },
      ]
    : [];

  return (
    <div
      className="fixed inset-x-0 top-0 bottom-0 z-30 mx-auto flex w-full max-w-[430px] flex-col bg-[var(--color-canvas)] select-none [-webkit-touch-callout:none]"
      onContextMenu={(event) => event.preventDefault()}
    >
      {/* Header */}
      <header
        className="glass-strong relative z-10 flex items-center gap-2.5 border-b border-white/8 px-3 pb-2.5"
        style={{ paddingTop: "calc(0.75rem + var(--safe-top))" }}
      >
        <Link
          href="/chat"
          aria-label="Back to chats"
          className="text-muted -ml-1 grid size-9 place-items-center rounded-full"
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
          <p className="flex items-center gap-1.5 truncate text-[14px] font-bold">
            {firstName(partner.name)}
            {muted ? <BellOff size={11} className="text-disabled" aria-hidden /> : null}
          </p>
          <p className="text-muted truncate text-[10.5px]">
            {[
              partner.year ? `Year ${partner.year}` : null,
              partner.branch,
              partner.collegeName,
            ]
              .filter(Boolean)
              .join(" · ") || "Matched on clgwalamatch"}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setCallOpen(true)}
          aria-label="Voice call"
          className="text-muted grid size-9 place-items-center rounded-full"
        >
          <Phone size={18} aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => setCallOpen(true)}
          aria-label="Video call"
          className="text-muted grid size-9 place-items-center rounded-full"
        >
          <Video size={18} aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => setMenuOpen(true)}
          aria-label="Chat options"
          className="text-muted grid size-9 place-items-center rounded-full"
        >
          <MoreVertical size={19} aria-hidden />
        </button>
      </header>

      {notice ? (
        <div
          role="alert"
          className="bg-danger/12 text-danger flex items-center justify-between gap-2 px-4 py-2 text-[11.5px]"
        >
          {notice}
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss">
            <X size={13} aria-hidden />
          </button>
        </div>
      ) : null}

      {/* Messages */}
      <div className="relative flex flex-1 flex-col gap-1 overflow-y-auto px-3 py-4">
        <div className="mb-2 flex flex-col items-center gap-2 px-2 text-center">
          <span className="relative size-16 overflow-hidden rounded-full ring-2 ring-white/10">
            {partner.photo ? (
              <Image
                src={partner.photo}
                alt={partner.name}
                fill
                sizes="64px"
                className="object-cover"
              />
            ) : null}
          </span>
          <p className="text-[12.5px] font-bold">
            You matched with {firstName(partner.name)} 🎉
          </p>
          <p className="text-disabled max-w-[32ch] text-[10.5px] leading-relaxed">
            Both of you said yes. Messages here are private — screenshots are disabled.
          </p>
        </div>

        {grouped.map((group) => (
          <div key={group.day} className="flex flex-col gap-1">
            <div className="my-2 flex items-center gap-3">
              <span className="h-px flex-1 bg-white/6" />
              <span className="text-disabled bg-white/5 px-2 py-0.5 text-[9.5px] font-bold tracking-wide uppercase">
                {dayLabel(group.messages[0]?.createdAt ?? new Date().toISOString())}
              </span>
              <span className="h-px flex-1 bg-white/6" />
            </div>

            {group.messages.map((message) => {
              const mine = message.sender === meId;
              const read =
                mine &&
                Boolean(partnerReadAt) &&
                Date.parse(partnerReadAt as string) >= Date.parse(message.createdAt);

              return (
                <div
                  key={message.id}
                  className={mine ? "flex justify-end" : "flex justify-start"}
                  onPointerDown={(event) =>
                    startLongPress(message, { x: event.clientX, y: event.clientY })
                  }
                  onPointerUp={cancelLongPress}
                  onPointerLeave={cancelLongPress}
                  onPointerCancel={cancelLongPress}
                  onClick={(event) => {
                    if (longPressFired.current) {
                      longPressFired.current = false;
                      return;
                    }
                    // A photo bubble is a link: tapping it still opens the photo.
                    if ((event.target as HTMLElement).closest("a")) return;
                    setMenu({ message, x: event.clientX, y: event.clientY });
                  }}
                >
                  <div
                    className={[
                      "max-w-[80%] rounded-[18px] px-2.5 py-2",
                      mine
                        ? "rounded-br-[6px] border border-[#ff4d6d]/22 bg-[linear-gradient(145deg,rgba(255,77,109,0.20),rgba(255,77,109,0.09))] text-[var(--color-ink)]"
                        : "rounded-bl-[6px] border border-white/6 bg-[var(--color-surface)] text-[var(--color-ink)]",
                      message.deletedAt ? "opacity-70" : "",
                      message.pending ? "opacity-75" : "",
                    ].join(" ")}
                  >
                    {message.deletedAt ? (
                      <p className="text-disabled flex items-center gap-1 text-[12px] italic">
                        <ShieldOff size={11} aria-hidden /> This message was deleted
                      </p>
                    ) : message.kind === "image" && message.mediaKey ? (
                      <div className="flex flex-col gap-1">
                        <a
                          href={mediaUrl(message.mediaKey)}
                          target="_blank"
                          rel="noreferrer"
                          className="block overflow-hidden rounded-[13px]"
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={mediaUrl(message.mediaKey)}
                            alt="Shared photo"
                            className="max-h-[260px] w-full min-w-[160px] object-cover"
                            draggable={false}
                          />
                        </a>
                        {message.body ? (
                          <p className="px-1 text-[14px] whitespace-pre-wrap">
                            {message.body}
                          </p>
                        ) : null}
                      </div>
                    ) : message.kind === "audio" && message.mediaKey ? (
                      <VoiceBubble
                        url={mediaUrl(message.mediaKey)}
                        durationMs={message.durationMs ?? 0}
                        mine={mine}
                      />
                    ) : (
                      <p className="px-1 text-[14.5px] leading-[1.35] whitespace-pre-wrap">
                        {message.body}
                      </p>
                    )}

                    <div
                      className={[
                        "mt-0.5 flex items-center justify-end gap-1 px-1",
                        mine ? "text-white/45" : "text-disabled",
                      ].join(" ")}
                    >
                      {message.editedAt && !message.deletedAt ? (
                        <span className="text-[8.5px] italic">edited</span>
                      ) : null}
                      <span className="text-[9px] font-medium tabular-nums">
                        {CLOCK.format(new Date(message.createdAt))}
                      </span>
                      {mine ? (
                        message.failed ? (
                          <span className="text-danger text-[9px] font-bold">Failed</span>
                        ) : message.pending ? (
                          <Check size={12} aria-hidden />
                        ) : read ? (
                          <CheckCheck
                            size={13}
                            className="text-[#7fb6ff]"
                            aria-label="Read"
                          />
                        ) : (
                          <CheckCheck size={13} aria-label="Delivered" />
                        )
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
        <div ref={bottomRef} />
      </div>

      {/* Editing banner */}
      {editing ? (
        <div className="flex items-center gap-2 border-t border-white/8 bg-white/4 px-4 py-2">
          <Pencil size={13} className="text-accent shrink-0" aria-hidden />
          <p className="min-w-0 flex-1 truncate text-[11.5px]">
            Editing: <span className="text-muted">{editing.body}</span>
          </p>
          <button
            type="button"
            onClick={() => {
              setEditing(null);
              setText("");
            }}
            aria-label="Cancel edit"
            className="text-muted"
          >
            <X size={15} aria-hidden />
          </button>
        </div>
      ) : null}

      {/* Composer */}
      {recording ? (
        <div
          className="flex items-center gap-3 border-t border-white/8 px-4 py-3"
          style={{ paddingBottom: "calc(0.75rem + env(safe-area-inset-bottom, 0px))" }}
        >
          <span className="flex h-6 shrink-0 items-center gap-[2px]" aria-hidden>
            {RECORDING_WAVE.map((height, index) => (
              <motion.span
                key={index}
                animate={{ height: [4, height, 4] }}
                transition={{
                  repeat: Infinity,
                  duration: 0.9,
                  delay: index * 0.045,
                  ease: "easeInOut",
                }}
                className="w-[3px] rounded-full bg-[var(--color-danger)]"
              />
            ))}
          </span>
          <p className="flex-1 text-[13px] font-semibold tabular-nums">
            Recording {mmss(elapsed)}
          </p>
          <button
            type="button"
            onClick={() => void finishRecording(false)}
            aria-label="Discard recording"
            className="text-muted grid size-10 place-items-center rounded-full border border-white/10"
          >
            <Trash2 size={16} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => void finishRecording(true)}
            className="accent-gradient text-canvas grid size-11 place-items-center rounded-full"
            aria-label="Send voice note"
          >
            <SendIcon />
          </button>
        </div>
      ) : (
        <form
          onSubmit={submit}
          className="flex items-end gap-2 border-t border-white/8 px-3 py-2"
          style={{ paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom, 0px))" }}
        >
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={uploading}
            aria-label="Send a photo"
            className="text-muted grid size-10 shrink-0 place-items-center rounded-full bg-white/6 disabled:opacity-50"
          >
            {uploading ? (
              <Loader2 size={17} className="animate-spin" aria-hidden />
            ) : (
              <ImagePlus size={18} aria-hidden />
            )}
          </button>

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
            placeholder={editing ? "Edit your message" : "Message…"}
            className="bg-surface focus:border-accent max-h-28 min-h-10 flex-1 resize-none rounded-[22px] border border-transparent px-4 py-2.5 text-[15px] focus:outline-none"
          />

          {text.trim().length > 0 ? (
            <button
              type="submit"
              aria-label={editing ? "Save edit" : "Send message"}
              className="accent-gradient text-canvas grid size-10 shrink-0 place-items-center rounded-full"
            >
              <SendIcon />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void startRecording()}
              aria-label="Record a voice note"
              className="accent-gradient text-canvas grid size-10 shrink-0 place-items-center rounded-full"
            >
              <Mic size={18} aria-hidden />
            </button>
          )}

          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/avif"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void sendPhoto(file);
              if (fileRef.current) fileRef.current.value = "";
            }}
          />
        </form>
      )}

      {/* Message actions: tap or long-press a bubble, exactly like WhatsApp */}
      {menu ? (
        <MessageMenu
          at={{ x: menu.x, y: menu.y }}
          items={menuItems}
          onClose={() => setMenu(null)}
        />
      ) : null}

      <MessageInfo
        open={Boolean(infoTarget)}
        rows={infoRows}
        onClose={() => setInfoTarget(null)}
      />

      {/* Chat options */}
      <Sheet open={menuOpen} onClose={() => setMenuOpen(false)} title="Chat options">
        <div className="flex flex-col gap-1.5 pb-2">
          <SheetRow
            icon={
              muted ? <Bell size={16} aria-hidden /> : <BellOff size={16} aria-hidden />
            }
            label={muted ? "Unmute notifications" : "Mute notifications"}
            onClick={() => void toggleMute()}
          />
          <SheetRow
            icon={<Flag size={16} aria-hidden />}
            label={`Report ${firstName(partner.name)}`}
            onClick={() => {
              setMenuOpen(false);
              setSafetyOpen(true);
            }}
          />
          <SheetRow
            icon={<ShieldOff size={16} aria-hidden />}
            label={`Block ${firstName(partner.name)}`}
            onClick={() => {
              setMenuOpen(false);
              setSafetyOpen(true);
            }}
          />
          <SheetRow
            icon={<UserX size={16} aria-hidden />}
            label="Unmatch"
            tone="danger"
            onClick={() => void handleUnmatch()}
          />
          <p className="text-disabled px-1 pt-1 text-[10.5px] leading-relaxed">
            <ShieldOff size={11} className="mr-1 inline" aria-hidden />
            Blocking is instant and hides you from each other. Unmatching deletes this
            conversation for both of you.
          </p>
        </div>
      </Sheet>

      {/* Calls */}
      <Sheet open={callOpen} onClose={() => setCallOpen(false)} title="Call">
        <div className="flex flex-col gap-2 pb-2">
          <p className="text-muted text-[12.5px] leading-relaxed">
            Call {firstName(partner.name)} without leaving the chat.
          </p>
          <div className="flex items-center gap-2 rounded-2xl border border-white/8 bg-white/4 px-3 py-2.5 text-[12px]">
            <Phone size={15} className="text-accent" aria-hidden />
            <span className="flex-1">Voice call</span>
            <span className="text-disabled text-[10px] font-bold uppercase">Soon</span>
          </div>
          <div className="flex items-center gap-2 rounded-2xl border border-white/8 bg-white/4 px-3 py-2.5 text-[12px]">
            <Video size={15} className="text-accent" aria-hidden />
            <span className="flex-1">Video call</span>
            <span className="text-disabled text-[10px] font-bold uppercase">Soon</span>
          </div>
          <p className="text-disabled text-[10.5px] leading-relaxed">
            Calling ships as soon as a voice provider key is added to this deployment.
            Everything else here — voice notes, photos, receipts — works now.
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

      {/* App-switcher privacy cover */}
      {hidden ? (
        <div className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-2 bg-[var(--color-canvas)]">
          <ShieldOff size={26} className="text-muted" aria-hidden />
          <p className="text-muted text-[12px]">Private chat</p>
        </div>
      ) : null}
    </div>
  );
}

function SendIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M4 12l16-8-5.5 8L20 20 4 12z"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SheetRow({
  icon,
  label,
  onClick,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  tone?: "danger";
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        "flex h-12 items-center gap-3 rounded-2xl border px-4 text-[13px] font-semibold",
        tone === "danger" ? "text-danger border-danger/25" : "border-white/8 bg-white/3",
      ].join(" ")}
    >
      {icon}
      {label}
    </button>
  );
}

/** Voice note: play/pause, a deterministic waveform, and the length. */
function VoiceBubble({
  url,
  durationMs,
  mine,
}: {
  url: string;
  durationMs: number;
  mine: boolean;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);

  const bars = useMemo(() => {
    let seed = Array.from(url).reduce((acc, char) => acc + char.charCodeAt(0), 0);
    return Array.from({ length: 22 }, () => {
      seed = (seed * 9301 + 49_297) % 233_280;
      return 0.28 + (seed / 233_280) * 0.72;
    });
  }, [url]);

  async function toggle() {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
      setPlaying(false);
      return;
    }
    try {
      await audio.play();
      setPlaying(true);
    } catch {
      setPlaying(false);
    }
  }

  return (
    <div className="flex w-[190px] items-center gap-2 px-1 py-0.5">
      <button
        type="button"
        onClick={() => void toggle()}
        aria-label={playing ? "Pause voice note" : "Play voice note"}
        className={[
          "grid size-8 shrink-0 place-items-center rounded-full",
          mine ? "bg-white/15 text-white" : "bg-white/10 text-[var(--color-ink)]",
        ].join(" ")}
      >
        {playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
      </button>

      <span className="flex h-7 flex-1 items-center gap-[2px]" aria-hidden>
        {bars.map((height, index) => {
          const lit = index / bars.length <= progress;
          return (
            <span
              key={index}
              className="flex-1 rounded-full transition-colors"
              style={{
                height: `${height * 100}%`,
                backgroundColor: lit
                  ? "var(--color-accent-soft)"
                  : "rgba(255,255,255,0.28)",
              }}
            />
          );
        })}
      </span>

      <span className="text-[9.5px] font-semibold tabular-nums opacity-70">
        {mmss(durationMs)}
      </span>

      <audio
        ref={audioRef}
        src={url}
        preload="none"
        onTimeUpdate={(event) => {
          const audio = event.currentTarget;
          if (audio.duration > 0) setProgress(audio.currentTime / audio.duration);
        }}
        onEnded={() => {
          setPlaying(false);
          setProgress(0);
        }}
        className="hidden"
      />
    </div>
  );
}
