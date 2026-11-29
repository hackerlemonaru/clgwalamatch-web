"use client";

import { AnimatePresence, motion } from "framer-motion";
import { Flag, Loader2, MessageCircle, Plus, Send, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sheet } from "@/components/ui/sheet";
import { haptic } from "@/lib/haptics";
import { findBanned } from "@/lib/moderation/banned-words";
import type { FeaturedPost } from "@/lib/samachar/queries";
import {
  REACTIONS,
  REPORT_REASONS,
  SECTIONS,
  SECTION_LABEL,
  type Reaction,
  type ReportReason,
  type SamacharCommentView,
  type SamacharPostView,
  type Section,
} from "@/lib/samachar/types";
import {
  addSamacharComment,
  createSamacharPost,
  loadSamacharComments,
  reactToSamacharPost,
  reportSamacharPost,
  toggleSamacharUpvote,
} from "@/server/actions/samachar";

const PAPER = "#f5efe0";
const INK = "#1a1712";
const INK_SOFT = "#5a554a";
const SERIF = "Georgia, 'Times New Roman', serif";

function timeAgo(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** A geometric kabootar. No emoji, no clip-art. */
function Kabootar({ size = 46 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      stroke={INK}
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M30 15c4.5 1 7.5 4.2 7.5 8.5C37.5 30.2 31.8 35 24.5 35H16" />
      <path d="M16 35c-3.2 0-5.6-2.4-5.6-5.5 0-2.8 1.8-4.8 4.6-5.5" />
      <path d="M30 15c-1.8-2.9-4.6-4-7.6-3.2-2.2.6-3.8 2.5-4.2 4.8" />
      <path d="M36.5 15.5 42 13l-2.6 4.6" />
      <circle cx="29.6" cy="14.2" r="0.85" fill={INK} stroke="none" />
      <path d="M18 35v6M26 35v6" />
      <path d="M12.5 22.5c-4-1.6-6.8-.4-7.5 2.6 2.8.9 5.6.5 7.5-2.6Z" />
      <path d="M22 24.5c3 0 5.5 1.6 6.5 4" />
    </svg>
  );
}

function SectionTag({ section, light = false }: { section: Section; light?: boolean }) {
  return (
    <span
      className="text-[9.5px] font-extrabold tracking-[0.16em] uppercase"
      style={{ color: light ? "#b3132f" : "#ff6b7f" }}
    >
      {SECTION_LABEL[section]}
    </span>
  );
}

export function SamacharFeed({
  posts: initialPosts,
  featured,
  issue,
  today,
}: {
  posts: SamacharPostView[];
  featured: FeaturedPost | null;
  issue: number;
  today: string;
}) {
  const [posts, setPosts] = useState(initialPosts);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [trayOpen, setTrayOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [comments, setComments] = useState<Record<string, SamacharCommentView[]>>({});
  const [commentsLoading, setCommentsLoading] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  /** One serial queue per post: taps never wait, the server still sees them in order. */
  const queues = useRef(new Map<string, Promise<unknown>>());

  const detail = useMemo(
    () => posts.find((post) => post.id === detailId) ?? null,
    [detailId, posts],
  );
  const detailComments = detail ? (comments[detail.id] ?? []) : [];
  const draftBanned = Boolean(findBanned(draft));

  useEffect(() => {
    setTrayOpen(false);
    setDraft("");
  }, [detailId]);

  /** Nothing in the UI awaits this; the action runs behind the optimistic state. */
  const enqueue = useCallback((key: string, task: () => Promise<void>) => {
    const previous = queues.current.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    queues.current.set(key, next);
    void next.finally(() => {
      if (queues.current.get(key) === next) queues.current.delete(key);
    });
  }, []);

  function flash(text: string) {
    setToast(text);
    window.setTimeout(() => setToast(null), 2200);
  }

  useEffect(() => {
    if (!detailId) return;
    const postId = detailId;
    if (comments[postId]) return;
    setCommentsLoading(postId);
    void loadSamacharComments({ postId })
      .then((result) => {
        if (result.ok) {
          setComments((current) => ({ ...current, [postId]: result.data }));
        }
      })
      .finally(() => {
        setCommentsLoading((current) => (current === postId ? null : current));
      });
  }, [detailId, comments]);

  function upvote(post: SamacharPostView) {
    setPosts((current) =>
      current.map((item) =>
        item.id === post.id
          ? {
              ...item,
              viewerUpvoted: !item.viewerUpvoted,
              upvotes: Math.max(0, item.upvotes + (item.viewerUpvoted ? -1 : 1)),
            }
          : item,
      ),
    );
    // An upvote is the smallest possible "yes"; one short tick, not a pattern.
    haptic("like");
    enqueue(`vote:${post.id}`, async () => {
      const result = await toggleSamacharUpvote({ postId: post.id });
      if (!result.ok) {
        flash(result.message);
        return;
      }
      setPosts((current) =>
        current.map((item) =>
          item.id === post.id
            ? {
                ...item,
                viewerUpvoted: result.data.upvoted,
                upvotes: result.data.upvotes,
              }
            : item,
        ),
      );
    });
  }

  function react(post: SamacharPostView, emoji: Reaction) {
    if (post.viewerReaction === emoji) return;
    const previous = post.viewerReaction;
    setPosts((current) =>
      current.map((item) => {
        if (item.id !== post.id) return item;
        const counts = { ...item.reactions };
        if (previous) counts[previous] = Math.max(0, (counts[previous] ?? 1) - 1);
        counts[emoji] = (counts[emoji] ?? 0) + 1;
        return {
          ...item,
          viewerReaction: emoji,
          reactions: counts,
          reactionCount: Object.values(counts).reduce((sum, value) => sum + value, 0),
        };
      }),
    );
    haptic("select");
    enqueue(`react:${post.id}`, async () => {
      const result = await reactToSamacharPost({ postId: post.id, emoji });
      if (!result.ok) flash(result.message);
    });
  }

  function submitComment() {
    if (!detail) return;
    const body = draft.trim();
    if (!body || sending || body.length > 280 || findBanned(body)) return;
    const postId = detail.id;
    const tempId = `pending-${Date.now()}`;
    setDraft("");
    setSending(true);
    setComments((current) => ({
      ...current,
      [postId]: [
        ...(current[postId] ?? []),
        { id: tempId, body, createdAt: new Date().toISOString() },
      ],
    }));
    setPosts((current) =>
      current.map((item) =>
        item.id === postId ? { ...item, commentCount: item.commentCount + 1 } : item,
      ),
    );
    void addSamacharComment({ postId, body })
      .then((result) => {
        if (!result.ok) {
          setComments((current) => ({
            ...current,
            [postId]: (current[postId] ?? []).filter((item) => item.id !== tempId),
          }));
          setPosts((current) =>
            current.map((item) =>
              item.id === postId
                ? { ...item, commentCount: Math.max(0, item.commentCount - 1) }
                : item,
            ),
          );
          setDraft(body);
          flash(result.message);
          return;
        }
        setComments((current) => ({
          ...current,
          [postId]: (current[postId] ?? []).map((item) =>
            item.id === tempId ? result.data : item,
          ),
        }));
      })
      .finally(() => setSending(false));
  }

  async function report(reason: ReportReason) {
    if (!detail) return;
    const result = await reportSamacharPost({ postId: detail.id, reason });
    setReportOpen(false);
    flash(result.ok ? "report sent. thank you." : result.message);
  }

  return (
    <div className="pt-safe flex flex-col gap-4 px-4">
      <Masthead issue={issue} today={today} />

      <div className="sticky top-0 z-30 -mx-4 flex items-center justify-between gap-3 bg-gradient-to-b from-[var(--color-canvas)] via-[var(--color-canvas)]/95 to-transparent px-4 pt-1 pb-2">
        <p className="text-muted text-[10px] font-bold tracking-[0.16em] uppercase">
          The wall · {posts.length}
        </p>
        <button
          type="button"
          onClick={() => setComposeOpen(true)}
          className="tap flex h-10 items-center gap-1.5 rounded-full px-4 text-[13px] font-extrabold text-white shadow-[0_10px_24px_-12px_rgba(255,59,92,0.9)]"
          style={{ backgroundColor: "#ff3b5c" }}
        >
          <Plus size={15} strokeWidth={2.6} aria-hidden /> Post
        </button>
      </div>

      {featured ? (
        <button
          type="button"
          onClick={() => setDetailId(featured.id)}
          className="tap relative overflow-hidden rounded-2xl border border-[#ff3b5c]/20 bg-[linear-gradient(150deg,rgba(255,59,92,0.12),rgba(23,16,32,0.4))] px-4 py-4 text-left"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[9.5px] font-extrabold tracking-[0.16em] text-[#ff8fa3] uppercase">
              Most talked about
            </span>
            <span className="text-[10.5px] font-bold text-[var(--color-muted)]">
              ▲ {featured.upvotes}
            </span>
          </div>
          <p
            className="mt-2 text-[clamp(26px,7.4vw,34px)] leading-[1.08]"
            style={{ fontFamily: SERIF, fontWeight: 700, letterSpacing: "-0.02em" }}
          >
            {featured.heading}
          </p>
          <p className="text-disabled mt-2 text-[10.5px] font-semibold tracking-wide uppercase">
            {SECTION_LABEL[featured.section]}
            {featured.reactionCount > 0 ? ` · ${featured.reactionCount} reactions` : ""}
          </p>
        </button>
      ) : null}

      {posts.length === 0 ? (
        <div className="flex flex-col items-center gap-3 px-6 py-14 text-center">
          <Kabootar size={54} />
          <p className="text-[14px] font-bold">no gossips yet. / be the first</p>
          <p className="text-muted max-w-[260px] text-[12px] leading-snug">
            Press Post and drop it anonymously. Your name never appears.
          </p>
          <button
            type="button"
            onClick={() => setComposeOpen(true)}
            className="tap mt-1 flex h-10 items-center gap-1.5 rounded-full px-4 text-[12.5px] font-extrabold text-white"
            style={{ backgroundColor: "#ff3b5c" }}
          >
            <Plus size={14} aria-hidden /> Post
          </button>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {posts.map((post) => (
            <li key={post.id}>
              <button
                type="button"
                onClick={() => setDetailId(post.id)}
                className="tap flex h-full w-full flex-col gap-2 rounded-2xl border border-[#241a2e] bg-[#171020] px-4 py-3.5 text-left"
              >
                <SectionTag section={post.section} />
                <p
                  className="line-clamp-2 text-[19px] leading-[1.16] text-[var(--color-ink)]"
                  style={{
                    fontFamily: SERIF,
                    fontWeight: 700,
                    letterSpacing: "-0.015em",
                  }}
                >
                  {post.heading}
                </p>
                {post.branchFlair ? (
                  <span className="w-fit rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-[9px] font-bold tracking-[0.08em] text-[var(--color-muted)] uppercase">
                    [{post.branchFlair}]
                  </span>
                ) : null}
                <div className="text-disabled mt-auto flex items-center gap-3 pt-1 text-[10px] font-semibold">
                  <span className={post.viewerUpvoted ? "text-[#ff8fa3]" : ""}>
                    ▲ {post.upvotes}
                  </span>
                  <span>{timeAgo(post.createdAt)}</span>
                  {post.reactionCount > 0 ? (
                    <span>{post.reactionCount} react</span>
                  ) : null}
                  {post.commentCount > 0 ? (
                    <span className="flex items-center gap-1">
                      <MessageCircle size={10} aria-hidden /> {post.commentCount}
                    </span>
                  ) : null}
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}

      <AnimatePresence>
        {detail ? (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 overflow-y-auto bg-[var(--color-canvas)]/97 backdrop-blur-md"
          >
            <button
              type="button"
              aria-label="Close"
              onClick={() => setDetailId(null)}
              className="absolute inset-0"
            />
            <motion.div
              initial={{ y: 24, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 16, opacity: 0 }}
              transition={{ type: "spring", stiffness: 340, damping: 32 }}
              className="relative mx-auto flex min-h-dvh w-full max-w-[430px] flex-col px-5 pb-[calc(1.5rem+var(--safe-bottom))]"
              style={{ paddingTop: "calc(1.2rem + var(--safe-top))" }}
            >
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setReportOpen(true)}
                  aria-label="Report this post"
                  className="tap grid size-9 place-items-center rounded-full border border-white/10 bg-white/5 text-[var(--color-muted)]"
                >
                  <Flag size={14} aria-hidden />
                </button>
                <button
                  type="button"
                  onClick={() => setDetailId(null)}
                  aria-label="Close post"
                  className="tap grid size-9 place-items-center rounded-full border border-white/10 bg-white/5"
                >
                  <X size={16} aria-hidden />
                </button>
              </div>

              <div className="mt-6 flex flex-wrap items-center gap-2">
                <SectionTag section={detail.section} />
                {detail.branchFlair ? (
                  <span className="rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-[9px] font-bold tracking-[0.08em] text-[var(--color-muted)] uppercase">
                    [{detail.branchFlair}]
                  </span>
                ) : null}
                <span className="text-disabled text-[10px] font-semibold">
                  {timeAgo(detail.createdAt)}
                </span>
              </div>

              <h1
                className="mt-3 text-[clamp(28px,8vw,36px)] leading-[1.1]"
                style={{ fontFamily: SERIF, fontWeight: 700, letterSpacing: "-0.02em" }}
              >
                {detail.heading}
              </h1>
              <p className="mt-4 text-[14.5px] leading-relaxed whitespace-pre-wrap text-[var(--color-ink)]/88">
                {detail.body}
              </p>

              <section className="mt-7">
                <p className="text-muted text-[10px] font-bold tracking-[0.16em] uppercase">
                  Comments · {detail.commentCount}
                </p>

                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    submitComment();
                  }}
                  className="mt-2.5 flex items-center gap-2"
                >
                  <input
                    value={draft}
                    onChange={(event) => setDraft(event.target.value.slice(0, 280))}
                    maxLength={280}
                    placeholder="comment anonymously…"
                    aria-label="Write a comment"
                    className="h-11 min-w-0 flex-1 rounded-full border border-white/10 bg-white/5 px-4 text-[13px] focus:border-[var(--color-accent)]/60 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!draft.trim() || sending || draftBanned}
                    aria-label="Send comment"
                    className="tap grid size-11 shrink-0 place-items-center rounded-full text-white disabled:opacity-40"
                    style={{ backgroundColor: "#ff3b5c" }}
                  >
                    {sending ? (
                      <Loader2 size={15} className="animate-spin" aria-hidden />
                    ) : (
                      <Send size={15} aria-hidden />
                    )}
                  </button>
                </form>
                {draftBanned ? (
                  <p className="bg-danger/10 text-danger mt-2 rounded-xl px-3 py-2 text-[11px]">
                    abusive words not allowed — rephrase and post
                  </p>
                ) : null}

                {commentsLoading === detail.id ? (
                  <p className="text-disabled mt-3 text-[11.5px]">loading the trail…</p>
                ) : detailComments.length === 0 ? (
                  <p className="text-disabled mt-3 text-[11.5px]">
                    no comments yet. say the thing.
                  </p>
                ) : (
                  <ul className="mt-3 flex flex-col gap-2">
                    {detailComments.map((comment) => (
                      <li
                        key={comment.id}
                        className="rounded-2xl border border-white/8 bg-white/[0.04] px-3.5 py-2.5"
                      >
                        <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap">
                          {comment.body}
                        </p>
                        <p className="text-disabled mt-1.5 text-[9.5px] font-semibold tracking-wide uppercase">
                          {timeAgo(comment.createdAt)} · anonymous
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <div className="mt-auto pt-8">
                <div className="flex items-stretch gap-2">
                  <button
                    type="button"
                    onClick={() => upvote(detail)}
                    aria-pressed={detail.viewerUpvoted}
                    className={[
                      "tap flex h-12 flex-1 items-center justify-center gap-2 rounded-full border text-[13px] font-extrabold",
                      detail.viewerUpvoted
                        ? "border-[#ff3b5c]/45 bg-[#ff3b5c]/18 text-[#ffb3bf]"
                        : "border-white/12 bg-white/5 text-[var(--color-ink)]",
                    ].join(" ")}
                  >
                    ▲ {detail.upvotes}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTrayOpen((value) => !value)}
                    aria-expanded={trayOpen}
                    className="tap flex h-12 flex-1 items-center justify-center gap-2 rounded-full border border-white/12 bg-white/5 text-[13px] font-extrabold"
                  >
                    {detail.viewerReaction ?? "React"}
                    {detail.reactionCount > 0 ? (
                      <span className="text-muted text-[11px]">
                        {detail.reactionCount}
                      </span>
                    ) : null}
                  </button>
                </div>

                <AnimatePresence initial={false}>
                  {trayOpen ? (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: "auto", opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      className="overflow-hidden"
                    >
                      <div className="mt-3 flex justify-between gap-1.5">
                        {REACTIONS.map((emoji) => {
                          const count = detail.reactions[emoji] ?? 0;
                          const mine = detail.viewerReaction === emoji;
                          return (
                            <button
                              key={emoji}
                              type="button"
                              onClick={() => react(detail, emoji)}
                              aria-pressed={mine}
                              aria-label={`React ${emoji}`}
                              className={[
                                "tap flex h-12 flex-1 flex-col items-center justify-center rounded-2xl border text-[19px]",
                                mine
                                  ? "border-[#ff3b5c]/45 bg-[#ff3b5c]/14"
                                  : "border-white/8 bg-white/[0.04]",
                              ].join(" ")}
                            >
                              <span aria-hidden>{emoji}</span>
                              <span className="text-disabled text-[9px] font-bold">
                                {count || ""}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </motion.div>
                  ) : null}
                </AnimatePresence>
              </div>
            </motion.div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <ComposeSheet
        open={composeOpen}
        onClose={() => setComposeOpen(false)}
        onPublished={(post) => {
          setPosts((current) => [post, ...current]);
          setComposeOpen(false);
          flash("published.");
        }}
        onError={flash}
      />

      <Sheet
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        title="Report this post"
      >
        <div className="flex flex-col gap-2 pb-2">
          <p className="text-muted mb-1 text-[12px]">
            Goes to the moderator only. The poster is never told.
          </p>
          {REPORT_REASONS.map((reason) => (
            <button
              key={reason}
              type="button"
              onClick={() => void report(reason)}
              className="tap flex h-11 items-center rounded-2xl border border-white/8 bg-white/3 px-4 text-left text-[13px] font-semibold capitalize"
            >
              {reason}
            </button>
          ))}
        </div>
      </Sheet>

      <AnimatePresence>
        {toast ? (
          <motion.div
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            className="pointer-events-none fixed inset-x-0 z-[60] mx-auto w-fit rounded-full bg-white px-4 py-2 text-[12px] font-bold text-[#171020] shadow-xl"
            style={{ bottom: "calc(96px + var(--safe-bottom))" }}
            role="status"
          >
            {toast}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function Masthead({ issue, today }: { issue: number; today: string }) {
  return (
    <section
      className="relative overflow-hidden rounded-2xl px-5 pt-5 pb-4 shadow-[0_20px_50px_-30px_rgba(0,0,0,0.9)]"
      style={{ backgroundColor: PAPER, color: INK }}
    >
      <div className="flex items-start justify-between gap-2">
        <h1
          className="min-w-0 text-[clamp(26px,8.2vw,38px)] leading-none whitespace-nowrap"
          style={{ fontFamily: SERIF, fontWeight: 900, letterSpacing: "0.12em" }}
        >
          SAMACHAR
        </h1>
        <span className="mt-0.5 shrink-0 opacity-90">
          <Kabootar size={38} />
        </span>
      </div>

      <p
        className="mt-3 text-[10px] font-bold tracking-[0.13em] uppercase"
        style={{ color: INK_SOFT }}
      >
        Issue #{issue} · {today} · Price: free
      </p>

      <p className="mt-3 text-[12.5px] leading-snug italic" style={{ color: INK_SOFT }}>
        clg ki chatpati gossips, bina apna name bataye.
      </p>

      <div
        className="mt-4 border-t border-double pt-1"
        style={{ borderColor: "#c9c0ac" }}
      />
    </section>
  );
}

function ComposeSheet({
  open,
  onClose,
  onPublished,
  onError,
}: {
  open: boolean;
  onClose: () => void;
  onPublished: (post: SamacharPostView) => void;
  onError: (message: string) => void;
}) {
  const [section, setSection] = useState<Section>("gossip");
  const [heading, setHeading] = useState("");
  const [body, setBody] = useState("");
  const [posting, setPosting] = useState(false);

  const banned = Boolean(findBanned(heading) || findBanned(body));
  const canPost =
    !banned && heading.trim().length >= 3 && body.trim().length >= 3 && !posting;

  async function submit() {
    if (!canPost) return;
    setPosting(true);
    const result = await createSamacharPost({ section, heading, body });
    setPosting(false);
    if (!result.ok) {
      onError(result.message);
      return;
    }
    setHeading("");
    setBody("");
    setSection("gossip");
    onPublished(result.data);
  }

  return (
    <Sheet open={open} onClose={onClose} title="Post to Samachar">
      <div className="flex max-h-[76vh] flex-col gap-3 overflow-y-auto pb-1">
        <div className="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1">
          {SECTIONS.map((value) => {
            const active = section === value;
            return (
              <button
                key={value}
                type="button"
                onClick={() => setSection(value)}
                aria-pressed={active}
                className={[
                  "tap h-9 shrink-0 rounded-full border px-3 text-[11.5px] font-bold capitalize",
                  active
                    ? "border-[#ff3b5c]/40 bg-[#ff3b5c]/16 text-[#ffb3bf]"
                    : "border-white/10 bg-white/4 text-[var(--color-muted)]",
                ].join(" ")}
              >
                {SECTION_LABEL[value]}
              </button>
            );
          })}
        </div>

        <label className="flex flex-col gap-1">
          <input
            value={heading}
            onChange={(event) => setHeading(event.target.value.slice(0, 50))}
            maxLength={50}
            placeholder="heading…"
            className="h-12 w-full rounded-2xl border border-white/10 bg-white/5 px-4 text-[14.5px] focus:border-[var(--color-accent)]/60 focus:outline-none"
          />
          <span className="text-disabled text-right text-[10px] font-semibold">
            {heading.length}/50
          </span>
        </label>

        <label className="flex flex-col gap-1">
          <textarea
            value={body}
            onChange={(event) => setBody(event.target.value.slice(0, 600))}
            maxLength={600}
            rows={5}
            placeholder="tell it…"
            className="w-full resize-none rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-[14px] leading-relaxed focus:border-[var(--color-accent)]/60 focus:outline-none"
          />
          <span className="text-disabled text-right text-[10px] font-semibold">
            {body.length}/600
          </span>
        </label>

        {banned ? (
          <p
            role="alert"
            className="bg-danger/10 text-danger rounded-xl px-3 py-2 text-[11.5px]"
          >
            abusive words not allowed — rephrase and post
          </p>
        ) : null}

        <p className="text-disabled text-[10.5px] leading-snug">
          Your name, email and photo never appear on a post. Branch flair only if you have
          set one.
        </p>

        <button
          type="button"
          disabled={!canPost}
          onClick={() => void submit()}
          className="tap flex h-12 items-center justify-center gap-2 rounded-full text-[14px] font-extrabold text-white disabled:opacity-40"
          style={{ backgroundColor: "#ff3b5c" }}
        >
          {posting ? <Loader2 size={15} className="animate-spin" aria-hidden /> : null}
          {posting ? "Posting…" : "Post"}
        </button>
      </div>
    </Sheet>
  );
}
