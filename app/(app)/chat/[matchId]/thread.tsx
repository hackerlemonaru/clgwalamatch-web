"use client";

import { motion } from "framer-motion";
import { formatClock, formatDay, formatDayLabel, dayKey } from "@/lib/format-time";
import { haptic } from "@/lib/haptics";
import { useMountedNow } from "@/lib/use-mounted-now";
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
import { CallScreen, type CallViewData } from "@/components/app/call-screen";
import { MessageInfo, MessageMenu, type MenuItem } from "@/components/app/message-menu";
import { SafetySheet } from "@/components/app/safety-sheet";
import { Sheet } from "@/components/ui/sheet";
import { postOutboxMessage } from "@/lib/chatmesh/client/outbox-send";
import {
  cacheMessages,
  deleteCachedMessage,
  enqueueOutbox,
  flushOutbox,
  getCachedMessages,
  listOutbox,
  patchCachedMessage,
  replaceConversationMessages,
  updateOutbox,
  type CachedMessage,
  type OutboxItem,
  type OutboxPayload,
} from "@/lib/chatmesh/client/store";
import { useRealtimeHint } from "@/lib/chatmesh/realtime/client";
import type { RealtimeClientConfig } from "@/lib/chatmesh/realtime/client-types";
import { firstName } from "@/lib/text";
import { setConversationMuted, unmatch } from "@/server/actions/chat";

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
  sequence: number;
  revision: number;
  clientId?: string;
  pending?: boolean;
  failed?: boolean;
};

type Receipts = {
  myReadSequence: number;
  myDeliveredSequence: number;
  partnerReadSequence: number;
  partnerDeliveredSequence: number;
};

type SyncEnvelope = {
  v: number;
  eventId: string;
  type: string;
  seq: number;
  entityId: string | null;
  actorId: string | null;
  revision: number;
  occurredAt: string;
  payload: Record<string, unknown>;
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

function mediaUrl(key: string) {
  return `/api/media/${key.split("/").map(encodeURIComponent).join("/")}`;
}

function mmss(ms: number) {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** Normalizes a canonical API/event row into the thread's message shape. */
function normalizeMessage(raw: Record<string, unknown>): Message {
  const senderRaw = raw.sender ?? raw.senderId;
  return {
    id: String(raw.id),
    body: String(raw.body ?? ""),
    sender: String(senderRaw ?? ""),
    createdAt: String(raw.createdAt ?? new Date().toISOString()),
    readAt: (raw.readAt as string | null | undefined) ?? null,
    kind: String(raw.kind ?? "text"),
    mediaKey: (raw.mediaKey as string | null | undefined) ?? null,
    mediaMime: (raw.mediaMime as string | null | undefined) ?? null,
    durationMs: (raw.durationMs as number | null | undefined) ?? null,
    editedAt: (raw.editedAt as string | null | undefined) ?? null,
    deletedAt: (raw.deletedAt as string | null | undefined) ?? null,
    sequence: Number(raw.sequence ?? 0),
    revision: Number(raw.revision ?? 1),
    clientId: (raw.clientId as string | undefined) ?? undefined,
  };
}

/** Maps a queued offline operation to its optimistic bubble. */
function outboxToMessage(item: OutboxItem, meId: string): Message {
  return {
    id: `temp-${item.clientId}`,
    clientId: item.clientId,
    sequence: 0,
    revision: 0,
    body: item.payload.body,
    sender: meId,
    createdAt: new Date(item.createdAt).toISOString(),
    kind: item.payload.kind,
    mediaKey: item.payload.mediaKey ?? null,
    mediaMime: item.payload.mediaMime ?? null,
    durationMs: item.payload.durationMs ?? null,
    pending: item.state === "pending",
    failed: item.state === "failed",
  };
}

const RECORDING_WAVE = [9, 15, 21, 12, 18, 24, 13, 10, 17, 11];

export function Thread({
  matchId,
  meId,
  partner,
  initialMessages,
  initialReceipts,
  initialCursor,
  initialMuted,
  realtime,
}: {
  matchId: string;
  meId: string;
  partner: Partner;
  initialMessages: Message[];
  initialReceipts: Receipts;
  initialCursor: number;
  initialMuted: boolean;
  realtime: RealtimeClientConfig;
}) {
  const router = useRouter();
  const nowMs = useMountedNow();
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [partnerSeenSeq, setPartnerSeenSeq] = useState(
    initialReceipts.partnerReadSequence,
  );
  const [partnerDeliveredSeq, setPartnerDeliveredSeq] = useState(
    initialReceipts.partnerDeliveredSequence,
  );
  const partnerSeenRef = useRef(initialReceipts.partnerReadSequence);
  const partnerDeliveredRef = useRef(initialReceipts.partnerDeliveredSequence);
  const receiptSeqRef = useRef(
    Math.max(initialReceipts.myReadSequence, initialReceipts.myDeliveredSequence),
  );
  const readSeqRef = useRef(initialReceipts.myReadSequence);
  const cursorRef = useRef(initialCursor);
  const cancelledRef = useRef(false);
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
  const [call, setCall] = useState<CallViewData | null>(null);
  const [callBusy, setCallBusy] = useState<null | "voice" | "video">(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [hidden, setHidden] = useState(false);

  const [recording, setRecording] = useState<{ startedAt: number } | null>(null);
  const [elapsed, setElapsed] = useState(0);

  const bottomRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const readTimerRef = useRef<number | null>(null);
  const syncingRef = useRef(false);
  const syncQueuedRef = useRef(false);
  const syncNowRef = useRef<() => Promise<void>>(async () => {});
  const flushingRef = useRef(false);
  const flushAgainRef = useRef(false);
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

  /** Highest non-pending message sequence currently rendered in this window. */
  const maxDisplayedSeq = useCallback(() => {
    let max = 0;
    for (const message of messagesRef.current) {
      if (!message.pending && !message.failed && message.sequence > max)
        max = message.sequence;
    }
    return max;
  }, []);

  const postReceipt = useCallback(
    async (kind: "delivered" | "read", sequence: number) => {
      try {
        await fetch("/api/chatmesh/receipts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ matchId, kind, sequence }),
        });
      } catch {
        // Receipts are retried by the next sync cycle.
      }
    },
    [matchId],
  );

  /**
   * Seen is only sent while this thread is visible and focused, and only after
   * the display has settled (coalesced 800 ms), for the highest rendered
   * contiguous sequence. Never on page render, never while hidden.
   */
  const scheduleReadReceipt = useCallback(() => {
    if (document.visibilityState !== "visible" || !document.hasFocus()) return;
    if (readTimerRef.current) window.clearTimeout(readTimerRef.current);
    readTimerRef.current = window.setTimeout(() => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const seq = maxDisplayedSeq();
      // Read is tracked separately from delivered: a message that arrives while
      // this tab is unfocused advances delivered first, and Seen must still be
      // sent when the tab is focused again.
      if (seq > readSeqRef.current) {
        readSeqRef.current = seq;
        void postReceipt("read", seq);
      }
    }, 800);
  }, [maxDisplayedSeq, postReceipt]);

  const mergeMessage = useCallback((incoming: Message) => {
    setMessages((current) => {
      const byServer = current.findIndex((message) => message.id === incoming.id);
      if (byServer >= 0) {
        const next = [...current];
        next[byServer] = {
          ...next[byServer],
          ...incoming,
          pending: false,
          failed: false,
        };
        return next;
      }
      const byClient = incoming.clientId
        ? current.findIndex((message) => message.clientId === incoming.clientId)
        : -1;
      if (byClient >= 0) {
        const next = [...current];
        next[byClient] = { ...incoming, pending: false, failed: false };
        return next;
      }
      const merged = [...current, incoming].sort((a, b) => {
        const as = a.sequence > 0 ? a.sequence : Number.MAX_SAFE_INTEGER;
        const bs = b.sequence > 0 ? b.sequence : Number.MAX_SAFE_INTEGER;
        return as - bs;
      });
      // Bounded in-memory thread window; older history is paged on demand.
      return merged.slice(-300);
    });
  }, []);

  const applyEvent = useCallback(
    (event: SyncEnvelope) => {
      if (event.type === "message.created") {
        const raw = event.payload.message as
          (Partial<Message> & { senderId?: string; id?: string }) | undefined;
        if (!raw?.id) return;
        const created = normalizeMessage({
          ...raw,
          id: raw.id,
          createdAt: raw.createdAt ?? event.occurredAt,
          sequence: raw.sequence ?? event.seq,
        });
        mergeMessage(created);
        void cacheMessages(meId, matchId, [created]).catch(() => undefined);
        return;
      }
      if (event.type === "message.edited") {
        const messageId = event.payload.messageId as string | undefined;
        if (!messageId) return;
        setMessages((current) =>
          current.map((message) =>
            message.id === messageId && event.revision >= message.revision
              ? {
                  ...message,
                  body: (event.payload.body as string) ?? message.body,
                  editedAt:
                    (event.payload.editedAt as string) ?? message.editedAt ?? null,
                  revision: event.revision,
                }
              : message,
          ),
        );
        const editPatch: Partial<CachedMessage> = { revision: event.revision };
        if (typeof event.payload.body === "string") editPatch.body = event.payload.body;
        if (typeof event.payload.editedAt === "string") {
          editPatch.editedAt = event.payload.editedAt;
        }
        void patchCachedMessage(meId, matchId, messageId, editPatch).catch(
          () => undefined,
        );
        return;
      }
      if (event.type === "message.deleted") {
        const messageId = event.payload.messageId as string | undefined;
        if (!messageId) return;
        setMessages((current) =>
          current.map((message) =>
            message.id === messageId
              ? {
                  ...message,
                  body: "",
                  mediaKey: null,
                  mediaMime: null,
                  durationMs: null,
                  deletedAt: (event.payload.deletedAt as string) ?? event.occurredAt,
                  revision: event.revision,
                }
              : message,
          ),
        );
        void patchCachedMessage(meId, matchId, messageId, {
          body: "",
          mediaKey: null,
          mediaMime: null,
          durationMs: null,
          deletedAt: (event.payload.deletedAt as string) ?? event.occurredAt,
          revision: event.revision,
        }).catch(() => undefined);
        return;
      }
      if (event.type === "message.hidden") {
        if (event.actorId === meId && typeof event.payload.messageId === "string") {
          setMessages((current) =>
            current.filter((message) => message.id !== event.payload.messageId),
          );
          void deleteCachedMessage(meId, matchId, event.payload.messageId).catch(
            () => undefined,
          );
        }
        return;
      }
      if (event.type === "receipt.read" || event.type === "receipt.delivered") {
        if (event.actorId === meId) return;
        const seq = Number(event.payload.sequence ?? 0);
        if (event.type === "receipt.read") {
          if (seq > partnerSeenRef.current) {
            partnerSeenRef.current = seq;
            setPartnerSeenSeq(seq);
          }
          if (seq > partnerDeliveredRef.current) {
            partnerDeliveredRef.current = seq;
            setPartnerDeliveredSeq(seq);
          }
        } else if (seq > partnerDeliveredRef.current) {
          partnerDeliveredRef.current = seq;
          setPartnerDeliveredSeq(seq);
        }
      }
    },
    [matchId, meId, mergeMessage],
  );

  const loadSnapshot = useCallback(async () => {
    try {
      const [historyRes, receiptRes] = await Promise.all([
        fetch(`/api/chatmesh/conversations/${matchId}/history?limit=50`, {
          cache: "no-store",
        }),
        fetch(`/api/chatmesh/receipts?matchId=${matchId}`, { cache: "no-store" }),
      ]);
      if (historyRes.ok) {
        const payload = (await historyRes.json()) as {
          ok: boolean;
          data?: { messages: Array<Record<string, unknown>> };
        };
        if (payload.ok && payload.data) {
          const restored: Message[] = payload.data.messages.map((row) =>
            normalizeMessage(row),
          );
          setMessages(restored);
          messagesRef.current = restored;
          cursorRef.current = restored.reduce((max, m) => Math.max(max, m.sequence), 0);
          void replaceConversationMessages(
            meId,
            matchId,
            restored.filter((m) => m.sequence > 0),
          ).catch(() => undefined);
        }
      }
      if (receiptRes.ok) {
        const payload = (await receiptRes.json()) as { ok: boolean; data?: Receipts };
        if (payload.ok && payload.data) {
          partnerSeenRef.current = payload.data.partnerReadSequence;
          partnerDeliveredRef.current = payload.data.partnerDeliveredSequence;
          setPartnerSeenSeq(payload.data.partnerReadSequence);
          setPartnerDeliveredSeq(payload.data.partnerDeliveredSequence);
          receiptSeqRef.current = Math.max(
            receiptSeqRef.current,
            payload.data.myReadSequence,
            payload.data.myDeliveredSequence,
          );
          readSeqRef.current = Math.max(readSeqRef.current, payload.data.myReadSequence);
        }
      }
    } catch {
      // The next sync tick tries again.
    }
  }, [matchId, meId]);

  /**
   * Contiguous event replay on one shared transport. Phase 2 subscribes to the
   * dynamic realtime providers; hints only trigger this canonical sync. When a
   * provider is connected the safety poll is 60 s; without realtime it is 15 s.
   * Hidden tabs make zero requests; a send triggers an immediate sync.
   */
  const syncNow = useCallback(async () => {
    if (cancelledRef.current) return;
    if (syncingRef.current) {
      // A hint that arrives while a sync is in flight must not be lost: the
      // connected safety poll is 60 s, so run one more sync as soon as this
      // one finishes.
      syncQueuedRef.current = true;
      return;
    }
    syncingRef.current = true;
    try {
      for (let page = 0; page < 5; page += 1) {
        let maxEventSeq = 0;
        const response = await fetch(
          `/api/chatmesh/sync?conversation=${matchId}&after=${cursorRef.current}`,
          { cache: "no-store" },
        );
        if (response.status === 404 || !response.ok) return;
        const payload = (await response.json()) as {
          ok: boolean;
          data?: {
            reset: boolean;
            events?: SyncEnvelope[];
            nextCursor: number;
            hasMore?: boolean;
          };
        };
        if (!payload.ok || !payload.data) return;
        if (payload.data.reset) {
          await loadSnapshot();
          return;
        }
        const events = payload.data.events ?? [];
        for (const event of events) {
          if (event.type === "message.created") {
            const raw = event.payload.message as { sequence?: unknown } | undefined;
            const seq = Number(raw?.sequence ?? event.seq ?? 0);
            if (Number.isFinite(seq) && seq > maxEventSeq) maxEventSeq = seq;
          }
          if (event.type === "message.hidden" && event.actorId === meId) {
            setMessages((current) =>
              current.filter((message) => message.id !== event.payload.messageId),
            );
          } else {
            applyEvent(event);
          }
        }
        if (payload.data.nextCursor > cursorRef.current) {
          cursorRef.current = payload.data.nextCursor;
        }
        if (events.length > 0) {
          // Use the applied event sequence because messagesRef updates on the
          // next render; otherwise a freshly synced message can be skipped
          // and delivered is never posted until another event arrives.
          const seq = Math.max(maxDisplayedSeq(), maxEventSeq);
          if (seq > receiptSeqRef.current) {
            receiptSeqRef.current = Math.max(receiptSeqRef.current, seq);
            void postReceipt("delivered", seq);
          }
        }
        // Retry delivered on any later sync (for example after a failed POST
        // or after a refocus) even when no new events arrived.
        if (events.length === 0) {
          const seq = maxDisplayedSeq();
          if (seq > receiptSeqRef.current) {
            receiptSeqRef.current = Math.max(receiptSeqRef.current, seq);
            void postReceipt("delivered", seq);
          }
        }
        if (events.length > 0 || document.hasFocus()) {
          scheduleReadReceipt();
        }
        if (!payload.data.hasMore) break;
      }
    } catch {
      // Offline is not an error screen. The next tick retries.
    } finally {
      syncingRef.current = false;
      if (syncQueuedRef.current && !cancelledRef.current) {
        syncQueuedRef.current = false;
        void syncNowRef.current();
      }
    }
  }, [
    applyEvent,
    loadSnapshot,
    matchId,
    maxDisplayedSeq,
    meId,
    postReceipt,
    scheduleReadReceipt,
  ]);
  syncNowRef.current = syncNow;

  const realtimeStatus = useRealtimeHint(
    realtime,
    useCallback(() => {
      void syncNow();
      scheduleReadReceipt();
    }, [scheduleReadReceipt, syncNow]),
  );

  /**
   * Replays the persistent outbox in creation order. The shared sender keeps
   * the original clientId/idempotencyKey, applies a 20 s request deadline and
   * only removes an entry after a canonical ACK. The server deduplicates by
   * (matchId, sender, clientId), so a retry after timeout, reconnect, reload or
   * crash can never create a second message.
   */
  const flushQueue = useCallback(async () => {
    if (typeof indexedDB === "undefined") return;
    if (flushingRef.current) {
      flushAgainRef.current = true;
      return;
    }
    flushingRef.current = true;
    try {
      do {
        flushAgainRef.current = false;
        await flushOutbox(
          meId,
          (item) => postOutboxMessage(item),
          (item, message) => {
            if (message) {
              // Replace the optimistic row with the canonical durable ACK. The sync
              // cursor is NOT moved by our own ACK; replay pulls peer events in order.
              mergeMessage({ ...message, sender: message.sender || meId });
              void cacheMessages(meId, matchId, [message]).catch(() => undefined);
            }
            setNotice(null);
            void syncNow();
            scheduleReadReceipt();
          },
          (item) => {
            setMessages((current) =>
              current.map((message) =>
                message.clientId === item.clientId
                  ? { ...message, pending: false, failed: true }
                  : message,
              ),
            );
            setNotice(
              item.error && item.error !== "network" && item.error !== "timeout"
                ? item.error
                : "Couldn't send. Check your connection and try again.",
            );
          },
        );
      } while (flushAgainRef.current && !cancelledRef.current);
    } finally {
      flushingRef.current = false;
    }
  }, [matchId, meId, mergeMessage, scheduleReadReceipt, syncNow]);

  useEffect(() => {
    cancelledRef.current = false;
    const onForeground = () => {
      if (document.visibilityState === "visible") {
        void syncNow();
        void flushQueue();
        scheduleReadReceipt();
      }
    };
    const onOnline = () => {
      void syncNow();
      void flushQueue();
    };
    const syncTimer = window.setInterval(
      () => {
        if (document.visibilityState === "visible") void syncNow();
      },
      realtimeStatus === "connected" ? 60_000 : 15_000,
    );
    // Pending outbox entries retry on a short cadence while the thread is
    // visible, even if the realtime socket is already connected.
    const outboxTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") void flushQueue();
    }, 12_000);
    document.addEventListener("visibilitychange", onForeground);
    window.addEventListener("focus", onForeground);
    window.addEventListener("online", onOnline);
    void syncNow();
    return () => {
      cancelledRef.current = true;
      window.clearInterval(syncTimer);
      window.clearInterval(outboxTimer);
      document.removeEventListener("visibilitychange", onForeground);
      window.removeEventListener("focus", onForeground);
      window.removeEventListener("online", onOnline);
      if (readTimerRef.current) window.clearTimeout(readTimerRef.current);
    };
  }, [flushQueue, realtimeStatus, scheduleReadReceipt, syncNow]);

  // A newly connected realtime provider means missed hints may exist and any
  // queued outbox work should be replayed immediately.
  useEffect(() => {
    if (realtimeStatus === "connected") {
      void syncNow();
      void flushQueue();
    }
  }, [flushQueue, realtimeStatus, syncNow]);

  /**
   * Hydrate from the bounded IndexedDB cache, restore any queued offline
   * operations, then replay the queue. This is what makes a reload while
   * offline show the last 50 messages and keep unsent messages pending.
   */
  useEffect(() => {
    if (typeof indexedDB === "undefined") return;
    let cancelled = false;
    void (async () => {
      try {
        const cached = await getCachedMessages(meId, matchId);
        if (!cancelled && cached.length > 0) {
          for (const message of cached) mergeMessage(normalizeMessage(message));
        }
        const queued = await listOutbox(meId);
        if (!cancelled) {
          for (const item of queued.filter((entry) => entry.conversationId === matchId)) {
            setMessages((current) => {
              if (current.some((message) => message.clientId === item.clientId)) {
                return current;
              }
              return [...current, outboxToMessage(item, meId)];
            });
          }
        }
        await flushQueue();
      } catch {
        // IndexedDB unavailable (private mode): online path still works.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [flushQueue, matchId, meId, mergeMessage]);

  const deliver = useCallback(
    async (payload: OutboxPayload): Promise<boolean> => {
      const clientId = crypto.randomUUID();
      const tempId = `temp-${clientId}`;
      const temp: Message = {
        id: tempId,
        clientId,
        sequence: 0,
        revision: 0,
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

      if (typeof indexedDB !== "undefined") {
        try {
          const queued = await enqueueOutbox(meId, {
            clientId,
            conversationId: matchId,
            payload,
            createdAt: Date.now(),
            state: "pending",
            attempts: 0,
          });
          if (!queued) {
            // Never silently drop the draft. For text, remove the optimistic
            // bubble and let submit() restore the body to the composer.
            if (payload.kind === "text") {
              setMessages((current) =>
                current.filter((message) => message.id !== tempId),
              );
            } else {
              setMessages((current) =>
                current.map((message) =>
                  message.id === tempId
                    ? { ...message, pending: false, failed: true }
                    : message,
                ),
              );
            }
            setNotice(
              "Too many messages are waiting to send. Wait for the connection, then try again.",
            );
            return false;
          }
          await flushQueue();
          return true;
        } catch {
          // IndexedDB write failed: fall through to a direct send.
        }
      }

      // Direct send fallback when IndexedDB is unavailable. No durable queue
      // exists in this mode, so failures stay visible with a Retry action.
      const directItem: OutboxItem = {
        clientId,
        conversationId: matchId,
        payload,
        createdAt: Date.now(),
        state: "pending",
        attempts: 0,
      };
      const result = await postOutboxMessage(directItem);
      if (!result.ok) {
        setMessages((current) =>
          current.map((message) =>
            message.id === tempId
              ? { ...message, pending: false, failed: true }
              : message,
          ),
        );
        setNotice(
          result.error && result.error !== "network" && result.error !== "timeout"
            ? result.error
            : "Couldn't send. Check your connection and try again.",
        );
        return true;
      }
      if (result.message) {
        mergeMessage({ ...result.message, sender: result.message.sender || meId });
        void cacheMessages(meId, matchId, [result.message]).catch(() => undefined);
      }
      setNotice(null);
      void syncNow();
      scheduleReadReceipt();
      return true;
    },
    [flushQueue, matchId, meId, mergeMessage, scheduleReadReceipt, syncNow],
  );

  /** Requeues a failed outbox entry (or re-sends a direct fallback failure). */
  const retryFailedMessage = useCallback(
    async (message: Message) => {
      const clientId = message.clientId;
      if (!clientId) return;
      const queued = await listOutbox(meId).catch(() => [] as OutboxItem[]);
      const item = queued.find((entry) => entry.clientId === clientId);
      if (item) {
        await updateOutbox(meId, { ...item, state: "pending", error: undefined });
        setMessages((current) =>
          current.map((row) =>
            row.clientId === clientId ? { ...row, pending: true, failed: false } : row,
          ),
        );
        setNotice(null);
        await flushQueue();
        return;
      }
      // Not in the outbox (IndexedDB unavailable or queue was full): create a
      // fresh draft with a new clientId. Nothing was ever accepted by the server.
      setMessages((current) => current.filter((row) => row.id !== message.id));
      await deliver({
        body: message.body,
        kind:
          message.kind === "image" || message.kind === "audio" ? message.kind : "text",
        mediaKey: message.mediaKey ?? undefined,
        mediaMime: message.mediaMime ?? undefined,
        durationMs: message.durationMs ?? undefined,
      });
    },
    [deliver, flushQueue, meId],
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
        try {
          const response = await fetch(`/api/chatmesh/messages/${target.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ body, expectedRevision: target.revision }),
          });
          const result = (await response.json()) as {
            ok: boolean;
            message?: string;
            data?: {
              message: { body: string; editedAt: string | null; revision: number };
            };
          };
          if (!response.ok || !result.ok || !result.data) {
            setNotice(result.message ?? "Couldn't edit that message.");
            return;
          }
          const updated = result.data.message;
          setMessages((current) =>
            current.map((message) =>
              message.id === target.id
                ? {
                    ...message,
                    body: updated.body,
                    editedAt: updated.editedAt,
                    revision: updated.revision,
                  }
                : message,
            ),
          );
          void syncNow();
        } catch {
          setNotice("Couldn't edit that message. Check your connection and try again.");
        }
        return;
      }

      setText("");
      const accepted = await deliver({ body, kind: "text" });
      if (!accepted) {
        // Queue full: keep the unsent message in the composer.
        setText((current) => (current.length > 0 ? current : body));
      }
    },
    [deliver, editing, syncNow, text],
  );

  /**
   * Direct-to-R2 upload: ask for a scoped intent, PUT bytes straight to
   * storage (never through the Next function, so 8 MB photos fit under the
   * 4.5 MB Hobby body limit), then ask the server to verify the stored object.
   */
  async function uploadAttachment(file: File | Blob, kind: "image" | "audio") {
    const mime = (file.type || (kind === "audio" ? "audio/webm" : "image/jpeg"))
      .split(";")[0]!
      .trim()
      .toLowerCase();
    try {
      const intentRes = await fetch("/api/chat/upload", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "intent", kind, mime, size: file.size }),
      });
      const intent = (await intentRes.json()) as {
        ok: boolean;
        message?: string;
        data?: {
          key: string;
          uploadUrl: string;
          headers: Record<string, string>;
          mime: string;
        };
      };
      if (!intentRes.ok || !intent.ok || !intent.data) {
        setNotice(intent.message ?? "Upload failed.");
        return null;
      }

      const putRes = await fetch(intent.data.uploadUrl, {
        method: "PUT",
        headers: intent.data.headers,
        body: file,
      });
      if (!putRes.ok) {
        setNotice("Upload failed. Check your connection and try again.");
        return null;
      }

      const completeRes = await fetch("/api/chat/upload", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "complete", key: intent.data.key }),
      });
      const complete = (await completeRes.json()) as
        { ok: true; data: Attachment } | { ok: false; message: string };
      if (!completeRes.ok || !complete.ok) {
        setNotice(complete.ok ? "Upload failed." : complete.message);
        return null;
      }
      return complete.data;
    } catch {
      setNotice("Upload failed. Check your connection and try again.");
      return null;
    }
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

  /** Starts a call and hands the room straight to the full-screen screen. */
  async function startCall(kind: "voice" | "video") {
    if (callBusy) return;
    setCallBusy(kind);
    try {
      const response = await fetch("/api/calls", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ matchId, kind }),
      });
      const payload = (await response.json()) as {
        ok: boolean;
        data?: CallViewData;
        message?: string;
      };
      if (!payload.ok || !payload.data) {
        setNotice(payload.message ?? "Couldn’t start the call.");
        return;
      }
      setCall(payload.data);
    } catch {
      setNotice("Couldn’t start the call. Check your connection.");
    } finally {
      setCallBusy(null);
    }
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
          ? {
              ...item,
              deletedAt: new Date().toISOString(),
              body: "",
              mediaKey: null,
              mediaMime: null,
              durationMs: null,
            }
          : item,
      ),
    );
    try {
      const response = await fetch(`/api/chatmesh/messages/${message.id}`, {
        method: "DELETE",
      });
      const result = (await response.json()) as { ok: boolean; message?: string };
      if (!response.ok || !result.ok) {
        setMessages(snapshot);
        setNotice(result.message ?? "Couldn't delete that message.");
        return;
      }
      void syncNow();
    } catch {
      setMessages(snapshot);
      setNotice("Couldn't delete that message. Check your connection and try again.");
    }
  }

  /** Hides the bubble on my side only; the other person keeps it. */
  async function removeForMe(message: Message) {
    setMenu(null);
    const snapshot = messages;
    setMessages((current) => current.filter((item) => item.id !== message.id));
    try {
      const response = await fetch(`/api/chatmesh/messages/${message.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "me" }),
      });
      const result = (await response.json()) as { ok: boolean; message?: string };
      if (!response.ok || !result.ok) {
        setMessages(snapshot);
        setNotice(result.message ?? "Couldn't hide that message.");
        return;
      }
      messagesRef.current = messagesRef.current.filter((item) => item.id !== message.id);
      void syncNow();
    } catch {
      setMessages(snapshot);
      setNotice("Couldn't hide that message. Check your connection and try again.");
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

  const seenFor = (message: Message) =>
    message.sender === meId && message.sequence > 0 && partnerSeenSeq >= message.sequence;
  const deliveredFor = (message: Message) =>
    message.sender === meId &&
    message.sequence > 0 &&
    partnerDeliveredSeq >= message.sequence;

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
          value: `${formatDay(infoTarget.createdAt)} · ${formatClock(infoTarget.createdAt)}`,
        },
        ...(infoTarget.sender === meId
          ? [
              {
                label: "Receipt",
                value: seenFor(infoTarget)
                  ? "Seen"
                  : deliveredFor(infoTarget)
                    ? "Delivered"
                    : "Sent",
              },
            ]
          : []),
        ...(infoTarget.editedAt
          ? [{ label: "Edited", value: formatClock(infoTarget.editedAt) }]
          : []),
        {
          label: "Status",
          value: infoTarget.deletedAt
            ? "Deleted"
            : infoTarget.failed
              ? "Failed"
              : infoTarget.pending
                ? "Pending"
                : seenFor(infoTarget)
                  ? "Seen"
                  : deliveredFor(infoTarget)
                    ? "Delivered"
                    : "Sent",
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
          onClick={() => void startCall("voice")}
          disabled={callBusy !== null}
          aria-label="Voice call"
          className="text-muted grid size-9 place-items-center rounded-full disabled:opacity-40"
        >
          <Phone size={18} aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => void startCall("video")}
          disabled={callBusy !== null}
          aria-label="Video call"
          className="text-muted grid size-9 place-items-center rounded-full disabled:opacity-40"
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
                {formatDayLabel(
                  group.messages[0]?.createdAt ?? new Date().toISOString(),
                  nowMs,
                )}
              </span>
              <span className="h-px flex-1 bg-white/6" />
            </div>

            {group.messages.map((message) => {
              const mine = message.sender === meId;
              const seen = seenFor(message);
              const delivered = deliveredFor(message);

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
                        {formatClock(message.createdAt)}
                      </span>
                      {mine ? (
                        message.failed ? (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              void retryFailedMessage(message);
                            }}
                            aria-label="Retry failed message"
                            className="text-danger text-[9px] font-bold underline decoration-dotted underline-offset-2"
                          >
                            Failed · Retry
                          </button>
                        ) : message.pending ? (
                          <Check size={12} aria-label="Pending" />
                        ) : seen ? (
                          <CheckCheck
                            size={13}
                            className="text-[#7fb6ff]"
                            aria-label="Seen"
                          />
                        ) : delivered ? (
                          <CheckCheck size={13} aria-label="Delivered" />
                        ) : (
                          <Check size={12} aria-label="Sent" />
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
      {call ? <CallScreen call={call} onClose={() => setCall(null)} /> : null}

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
