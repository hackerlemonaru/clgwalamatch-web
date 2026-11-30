"use client";

import {
  AnimatePresence,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
} from "framer-motion";
import {
  Compass,
  Flag,
  GraduationCap,
  Heart,
  Send,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { SafetySheet } from "@/components/app/safety-sheet";
import { EmptyState } from "@/components/ui/empty-state";
import { Sheet } from "@/components/ui/sheet";
import { haptic } from "@/lib/haptics";
import type { DiscoveryCard } from "@/lib/matching/discovery";
import { firstName } from "@/lib/text";
import { likeUser, loadMoreDiscover, passUser } from "@/server/actions/discovery";
import { FilterSheet } from "./filter-sheet";

const INTENT_COPY: Record<string, string> = {
  dating: "Here to date",
  friends: "Here for friends",
  "see-where-it-goes": "Open to both",
};

const spring = { type: "spring", stiffness: 420, damping: 32 } as const;

/**
 * Two different gestures deserve two different feelings: a like is a short
 * double tick, a pass is one duller tick, a swipe threshold crossed is a tiny
 * one. All routed through lib/haptics so the Settings switch and iOS no-op
 * apply everywhere.
 */
function buzz(name: "like" | "pass" | "success" | "select") {
  haptic(name);
}

/**
 * One card, edge to edge.
 *
 * Hinge, Tinder and Bumble all give the photo the whole screen and float the
 * text over it. This does the same: the identity block is anchored to the
 * bottom of the photo behind a strong scrim, and the prompts read as a rule and
 * two lines instead of stacked grey boxes that chopped the photo in half.
 */
function CardBody({
  card,
  photoIndex,
  onPhoto,
}: {
  card: DiscoveryCard;
  photoIndex: number;
  onPhoto: (delta: number) => void;
}) {
  const photo = card.photos[photoIndex] ?? card.photos[0];

  return (
    <>
      {photo ? (
        <Image
          src={photo}
          alt={card.name}
          fill
          priority={photoIndex === 0}
          sizes="(max-width: 430px) 100vw, 430px"
          className="object-cover"
        />
      ) : (
        <div className="from-accent/40 to-surface absolute inset-0 bg-gradient-to-b" />
      )}

      <div className="pointer-events-none absolute inset-x-0 top-0 h-36 bg-gradient-to-b from-black/70 to-transparent" />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[72%] bg-gradient-to-t from-black via-black/70 to-transparent" />

      {card.photos.length > 1 ? (
        <div
          className="absolute inset-x-0 z-10 flex gap-1 px-4"
          style={{ paddingTop: "calc(var(--safe-top) + 4.6rem)" }}
        >
          {card.photos.map((_, index) => (
            <button
              key={index}
              type="button"
              aria-label={`Photo ${index + 1}`}
              onClick={() => onPhoto(index - photoIndex)}
              className={`h-[3px] flex-1 rounded-full transition-colors ${
                index === photoIndex ? "bg-white" : "bg-white/30"
              }`}
            />
          ))}
        </div>
      ) : null}

      <div
        className="absolute inset-x-0 bottom-0 z-10 flex flex-col gap-2.5 px-5 text-white"
        style={{
          paddingBottom: "calc(var(--tabbar-height) + var(--safe-bottom) + 6rem)",
        }}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {card.likedYou ? (
            <span className="bg-accent flex items-center gap-1 rounded-full px-2.5 py-1 text-[9.5px] font-extrabold tracking-[0.1em] text-white uppercase shadow-lg">
              <Heart size={9} fill="currentColor" aria-hidden /> Liked you
            </span>
          ) : null}
          {card.lookingFor ? (
            <span className="rounded-full border border-white/20 bg-black/30 px-2.5 py-1 text-[9.5px] font-bold tracking-[0.08em] text-white/85 uppercase backdrop-blur-md">
              {INTENT_COPY[card.lookingFor] ?? card.lookingFor}
            </span>
          ) : null}
        </div>

        <h2 className="text-[31px] leading-[1.02] font-extrabold tracking-[-0.04em] drop-shadow-[0_2px_14px_rgba(0,0,0,0.65)]">
          {card.name}
          {card.age ? (
            <span className="font-medium text-white/85">, {card.age}</span>
          ) : null}
        </h2>

        <p className="flex items-center gap-1.5 text-[12.5px] font-medium text-white/85">
          <GraduationCap size={13} aria-hidden />
          {[card.year ? `Year ${card.year}` : null, card.branch, card.collegeName]
            .filter(Boolean)
            .join(" · ")}
        </p>

        {card.bio ? (
          <p className="line-clamp-2 text-[13.5px] leading-snug text-white/90">
            {card.bio}
          </p>
        ) : null}

        {card.prompts.slice(0, 1).map((prompt) => (
          <div
            key={prompt.question}
            className="mt-0.5 border-l-2 border-[var(--color-accent-soft)] pl-3"
          >
            <p className="text-[9.5px] font-bold tracking-[0.14em] text-white/55 uppercase">
              {prompt.question}
            </p>
            <p className="mt-0.5 line-clamp-2 text-[13px] leading-snug font-medium">
              {prompt.answer}
            </p>
          </div>
        ))}
      </div>

      {card.photos.length > 1 ? (
        <>
          <button
            type="button"
            aria-label="Previous photo"
            onClick={() => onPhoto(-1)}
            className="absolute top-24 bottom-56 left-0 w-1/3"
          />
          <button
            type="button"
            aria-label="Next photo"
            onClick={() => onPhoto(1)}
            className="absolute top-24 right-0 bottom-56 w-1/3"
          />
        </>
      ) : null}
    </>
  );
}

export function DiscoverDeck({
  initialCards,
  initialCursor,
  viewerName,
  ageMin,
  ageMax,
  intent,
}: {
  initialCards: DiscoveryCard[];
  initialCursor: string | null;
  viewerName: string;
  ageMin: number;
  ageMax: number;
  intent: string;
}) {
  const [cards, setCards] = useState(initialCards);
  const [cursor, setCursor] = useState(initialCursor);
  const [index, setIndex] = useState(0);
  const [photoIndex, setPhotoIndex] = useState(0);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [match, setMatch] = useState<{ matchId: string; card: DiscoveryCard } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const x = useMotionValue(0);
  const rotate = useTransform(x, [-240, 240], [-12, 12]);
  const likeOpacity = useTransform(x, [30, 130], [0, 1]);
  const passOpacity = useTransform(x, [-130, -30], [1, 0]);

  const current = cards[index] ?? null;
  const next = cards[index + 1] ?? null;

  const advance = useCallback(() => {
    setIndex((value) => value + 1);
    setPhotoIndex(0);
    x.set(0);
  }, [x]);

  const like = useCallback(
    async (noteText?: string) => {
      if (!current) return;
      const card = current;
      advance();
      buzz("like");

      const result = await likeUser({
        targetId: card.userId,
        note: noteText,
        idempotencyKey: crypto.randomUUID(),
      });

      if (!result.ok) {
        setNotice(result.message);
        return;
      }
      if (result.data.matched && result.data.matchId) {
        setMatch({ matchId: result.data.matchId, card });
        buzz("success");
      }
    },
    [advance, current],
  );

  const pass = useCallback(async () => {
    if (!current) return;
    const card = current;
    advance();
    buzz("pass");
    const result = await passUser({
      targetId: card.userId,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!result.ok) setNotice(result.message);
  }, [advance, current]);

  // Desktop convenience: arrow keys mirror the two buttons. Ignored while a
  // dialog is open or the user is typing, so forms never eat a like.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey)
        return;
      if (match) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
          target.closest('[role="dialog"]'))
      ) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        void pass();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        void like();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [like, pass, match]);

  // Warm the next page while the deck still has two cards left, so the stack
  // never pauses between batches.
  useEffect(() => {
    if (!cursor || loadingMore) return;
    if (index < cards.length - 2) return;

    setLoadingMore(true);
    void loadMoreDiscover(cursor)
      .then((result) => {
        if (!result.ok) return;
        setCards((existing) => [...existing, ...result.data.cards]);
        setCursor(result.data.nextCursor);
      })
      .finally(() => setLoadingMore(false));
  }, [cards.length, cursor, index, loadingMore]);

  const headerContent = (
    <div className="flex items-start justify-between gap-3">
      <div>
        <p className="text-[10px] font-bold tracking-[0.16em] text-[var(--color-accent-soft)] uppercase">
          {cards.length - index} nearby
        </p>
        <h1 className="text-[22px] text-white drop-shadow-[0_2px_12px_rgba(0,0,0,0.6)]">
          Hey {firstName(viewerName)} 👋
        </h1>
      </div>
      <div className="flex shrink-0 gap-2">
        <motion.button
          type="button"
          whileTap={{ scale: 0.92 }}
          onClick={() => setFilterOpen(true)}
          aria-label="Adjust who you see"
          className="grid size-10 place-items-center rounded-full border border-white/15 bg-black/30 text-white/90 backdrop-blur-md"
        >
          <SlidersHorizontal size={17} aria-hidden />
        </motion.button>
        <motion.button
          type="button"
          whileTap={{ scale: 0.92 }}
          onClick={() => setSafetyOpen(true)}
          disabled={!current}
          aria-label="Report or block this profile"
          className="grid size-10 place-items-center rounded-full border border-white/15 bg-black/30 text-white/80 backdrop-blur-md disabled:opacity-40"
        >
          <Flag size={16} aria-hidden />
        </motion.button>
      </div>
    </div>
  );

  const filter = (
    <FilterSheet
      open={filterOpen}
      onClose={() => setFilterOpen(false)}
      ageMin={ageMin}
      ageMax={ageMax}
      intent={intent}
    />
  );

  if (!current) {
    return (
      <div className="pt-safe flex flex-1 flex-col px-4">
        <header className="px-1 pb-3">{headerContent}</header>
        <EmptyState
          icon={<Compass size={28} strokeWidth={1.5} aria-hidden />}
          title={loadingMore ? "Finding more people…" : "That's everyone for now"}
          body={
            loadingMore
              ? "Your campus and metro, refreshed."
              : "No one new in your metro inside this range. Widen your age range, or come back tonight — people usually join after class."
          }
          action={
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setFilterOpen(true)}
                className="accent-gradient text-canvas tap flex h-11 items-center justify-center rounded-full px-6 text-sm font-bold"
              >
                Adjust my filters
              </button>
              <Link
                href="/events"
                className="text-muted text-sm underline underline-offset-4"
              >
                See what&apos;s happening on campus
              </Link>
            </div>
          }
        />
        {filter}
        {match ? (
          <Sheet open onClose={() => setMatch(null)} title="It's a match!">
            <MatchBody match={match} onClose={() => setMatch(null)} />
          </Sheet>
        ) : null}
      </div>
    );
  }

  return (
    // -1.5rem cancels the shell's pb-tabbar so the card never creates a page
    // scrollbar behind its own overflow-hidden.
    <div className="relative flex h-[calc(100dvh-var(--tabbar-height)-var(--safe-bottom)-1.5rem)] flex-col overflow-hidden lg:mx-auto lg:h-[calc(100dvh-2rem)] lg:w-full lg:max-w-[460px] lg:rounded-[28px] lg:ring-1 lg:ring-[var(--color-line)]">
      <header
        className="absolute inset-x-0 top-0 z-20 px-4 pb-8"
        style={{ paddingTop: "calc(1.6rem + var(--safe-top))" }}
      >
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-40 bg-gradient-to-b from-black/70 to-transparent"
        />
        {headerContent}
      </header>

      {notice ? (
        <p
          role="alert"
          className="bg-danger/85 absolute inset-x-4 z-30 rounded-xl px-3 py-2 text-center text-xs font-semibold text-white backdrop-blur"
          style={{ bottom: "calc(var(--tabbar-height) + var(--safe-bottom) + 6.5rem)" }}
        >
          {notice}
        </p>
      ) : null}

      <div className="relative flex-1">
        {next ? (
          <div className="absolute inset-0 scale-[0.96] opacity-55">
            <CardBody card={next} photoIndex={0} onPhoto={() => undefined} />
          </div>
        ) : null}

        <AnimatePresence initial={false}>
          <motion.div
            key={current.userId}
            drag="x"
            dragConstraints={{ left: 0, right: 0 }}
            dragElastic={0.75}
            style={{ x, rotate }}
            initial={{ scale: 0.97, opacity: 0.85 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={spring}
            whileTap={{ cursor: "grabbing" }}
            onDragEnd={(_, info) => {
              if (info.offset.x > 115) void like();
              else if (info.offset.x < -115) void pass();
              else x.set(0);
            }}
            className="absolute inset-0 touch-pan-y overflow-hidden"
          >
            <CardBody
              card={current}
              photoIndex={photoIndex}
              onPhoto={(delta) =>
                setPhotoIndex((value) => {
                  const total = current.photos.length;
                  if (total <= 1) return 0;
                  buzz("select");
                  return (value + delta + total) % total;
                })
              }
            />
            <motion.span
              style={{ opacity: likeOpacity }}
              className="absolute top-32 left-6 -rotate-12 rounded-xl border-[3px] border-[#2ecc8f] px-3 py-1 text-xl font-extrabold text-[#2ecc8f]"
            >
              LIKE
            </motion.span>
            <motion.span
              style={{ opacity: passOpacity }}
              className="absolute top-32 right-6 rotate-12 rounded-xl border-[3px] border-[#ff5a5a] px-3 py-1 text-xl font-extrabold text-[#ff5a5a]"
            >
              NOPE
            </motion.span>
          </motion.div>
        </AnimatePresence>
      </div>

      {/* Tinder-style dock floating over the photo, above the tab bar */}
      <div
        className="absolute inset-x-0 z-20 flex items-center justify-center gap-4"
        style={{ bottom: "calc(var(--tabbar-height) + var(--safe-bottom) + 0.7rem)" }}
      >
        <motion.button
          type="button"
          whileTap={{ scale: 0.88 }}
          onClick={() => void pass()}
          aria-label={`Pass on ${current.name}`}
          className="grid size-[58px] place-items-center rounded-full border border-white/20 bg-black/40 text-white/85 shadow-[0_10px_30px_-10px_rgba(0,0,0,0.9)] backdrop-blur-md"
        >
          <X size={25} strokeWidth={2} aria-hidden />
        </motion.button>

        <motion.button
          type="button"
          whileTap={{ scale: 0.88 }}
          onClick={() => setNoteOpen(true)}
          aria-label={`Send ${current.name} a First Note`}
          className="grid size-11 place-items-center rounded-full border border-[var(--color-warning)]/45 bg-black/40 text-[var(--color-warning)] backdrop-blur-md"
        >
          <Send size={16} aria-hidden />
        </motion.button>

        <motion.button
          type="button"
          whileTap={{ scale: 0.88 }}
          onClick={() => void like()}
          aria-label={`Like ${current.name}`}
          className="accent-gradient grid size-[68px] place-items-center rounded-full text-white shadow-[0_16px_36px_-10px_rgba(255,77,109,0.85)] ring-1 ring-white/25"
        >
          <Heart size={28} fill="currentColor" aria-hidden />
        </motion.button>
      </div>

      <Sheet
        open={noteOpen}
        onClose={() => setNoteOpen(false)}
        title={`A note for ${current.name}`}
      >
        <div className="flex flex-col gap-3">
          <p className="text-muted text-sm">
            Say something only you would say. 140 characters, no &quot;hey&quot;.
          </p>
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value.slice(0, 140))}
            rows={3}
            autoFocus
            className="bg-raised rounded-2xl border border-white/8 px-4 py-3 text-base focus:border-[var(--color-accent)]/60 focus:outline-none"
            placeholder="Your Spotify wrapped says you only listen to one song…"
          />
          <p className="text-disabled text-right text-[11px]">{note.length}/140</p>
          <button
            type="button"
            disabled={note.trim().length === 0}
            onClick={() => {
              setNoteOpen(false);
              const text = note.trim();
              setNote("");
              void like(text);
            }}
            className="accent-gradient text-canvas flex h-12 items-center justify-center rounded-full text-[15px] font-bold disabled:opacity-40"
          >
            Send with my like
          </button>
        </div>
      </Sheet>

      {filter}

      {match ? (
        <Sheet open onClose={() => setMatch(null)} title="It's a match!">
          <MatchBody match={match} onClose={() => setMatch(null)} />
        </Sheet>
      ) : null}

      <SafetySheet
        open={safetyOpen}
        onClose={() => setSafetyOpen(false)}
        targetId={current.userId}
        targetName={current.name}
        onDone={() => advance()}
      />
    </div>
  );
}

function MatchBody({
  match,
  onClose,
}: {
  match: { matchId: string; card: DiscoveryCard };
  onClose: () => void;
}) {
  // Static for anyone who asked the OS to reduce motion: the heart still
  // appears, it just does not pop or breathe.
  const still = useReducedMotion();

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      {/* Match-found mark: spring entry, then a slow rose glow behind it. */}
      <div className="relative flex items-center justify-center">
        <motion.span
          aria-hidden
          className="bg-accent pointer-events-none absolute size-36 rounded-full blur-2xl"
          animate={
            still
              ? { opacity: 0.3 }
              : { opacity: [0.26, 0.46, 0.26], scale: [1, 1.12, 1] }
          }
          transition={
            still ? undefined : { duration: 2.6, repeat: Infinity, ease: "easeInOut" }
          }
        />
        <motion.img
          src="/brand/clgwalamatch-match-heart.png"
          alt=""
          aria-hidden
          width={140}
          height={140}
          loading="eager"
          fetchPriority="high"
          className="relative size-[140px] rounded-[28px]"
          initial={still ? false : { scale: 0.62, opacity: 0 }}
          animate={still ? undefined : { scale: 1, opacity: 1 }}
          transition={{ type: "spring", stiffness: 260, damping: 16 }}
        />
      </div>

      <div className="relative">
        <div className="accent-gradient absolute inset-0 -z-10 rounded-full opacity-40 blur-2xl" />
        <div className="relative aspect-[4/5] w-40 overflow-hidden rounded-[24px] ring-2 ring-white/20">
          {match.card.photos[0] ? (
            <Image
              src={match.card.photos[0]}
              alt={match.card.name}
              fill
              sizes="160px"
              className="object-cover"
            />
          ) : null}
        </div>
        <motion.span
          initial={{ scale: 0, rotate: -30 }}
          animate={{ scale: 1, rotate: 0 }}
          transition={{ type: "spring", stiffness: 320, damping: 16, delay: 0.1 }}
          className="accent-gradient absolute -right-3 -bottom-3 grid size-11 place-items-center rounded-full text-white shadow-lg"
        >
          <Heart size={20} fill="currentColor" aria-hidden />
        </motion.span>
      </div>

      <p className="text-muted max-w-[28ch] text-sm">
        {match.card.name} liked you too. Nobody has to make the first move… but someone
        should.
      </p>
      <Link
        href={`/chat/${match.matchId}`}
        onClick={onClose}
        className="accent-gradient text-canvas flex h-12 w-full items-center justify-center gap-2 rounded-full text-[15px] font-bold"
      >
        <Sparkles size={16} aria-hidden /> Say hi to {firstName(match.card.name)}
      </Link>
      <button
        type="button"
        onClick={onClose}
        className="text-muted h-10 text-sm font-semibold"
      >
        Keep swiping
      </button>
    </div>
  );
}
