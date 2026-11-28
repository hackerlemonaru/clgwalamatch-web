"use client";

import { motion, useMotionValue, useTransform } from "framer-motion";
import { Compass, Flag, Heart, Send, X } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { SafetySheet } from "@/components/app/safety-sheet";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Sheet } from "@/components/ui/sheet";
import type { DiscoveryCard } from "@/lib/matching/discovery";
import { firstName } from "@/lib/text";
import { likeUser, loadMoreDiscover, passUser } from "@/server/actions/discovery";

const INTENT_COPY: Record<string, string> = {
  dating: "Here to date",
  friends: "Here for friends",
  "see-where-it-goes": "Seeing where it goes",
};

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

      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/20 to-transparent" />

      {card.photos.length > 1 ? (
        <div className="absolute inset-x-0 top-3 flex gap-1 px-3" aria-hidden>
          {card.photos.map((_, index) => (
            <span
              key={index}
              className={`h-0.5 flex-1 rounded-full ${index === photoIndex ? "bg-white" : "bg-white/35"}`}
            />
          ))}
        </div>
      ) : null}

      <div className="absolute inset-x-0 top-0 flex justify-between p-3">
        <div className="flex gap-1.5">
          {card.likedYou ? (
            <span className="bg-accent text-canvas rounded-full px-2.5 py-1 text-[11px] font-bold">
              Liked you
            </span>
          ) : null}
          {card.lookingFor ? (
            <span className="rounded-full bg-black/45 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur">
              {INTENT_COPY[card.lookingFor] ?? card.lookingFor}
            </span>
          ) : null}
        </div>
      </div>

      <div className="absolute inset-x-0 bottom-0 flex flex-col gap-2 p-4 text-white">
        <h2 className="text-xl font-bold">
          {card.name}
          {card.age ? (
            <span className="font-normal text-white/80">, {card.age}</span>
          ) : null}
        </h2>
        <p className="text-sm text-white/85">
          {[card.year ? `Year ${card.year}` : null, card.branch, card.collegeName]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {card.bio ? <p className="text-sm text-white/85">{card.bio}</p> : null}
        {card.prompts[0] ? (
          <div className="rounded-xl bg-white/12 px-3 py-2 backdrop-blur">
            <p className="text-[11px] font-medium text-white/65">
              {card.prompts[0].question}
            </p>
            <p className="text-sm">{card.prompts[0].answer}</p>
          </div>
        ) : null}
      </div>

      {card.photos.length > 1 ? (
        <>
          <button
            type="button"
            aria-label="Previous photo"
            onClick={() => onPhoto(-1)}
            className="absolute inset-y-16 left-0 w-1/3"
          />
          <button
            type="button"
            aria-label="Next photo"
            onClick={() => onPhoto(1)}
            className="absolute inset-y-16 right-0 w-1/3"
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
}: {
  initialCards: DiscoveryCard[];
  initialCursor: string | null;
  viewerName: string;
}) {
  const [cards, setCards] = useState(initialCards);
  const [cursor, setCursor] = useState(initialCursor);
  const [index, setIndex] = useState(0);
  const [photoIndex, setPhotoIndex] = useState(0);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [match, setMatch] = useState<{ matchId: string; card: DiscoveryCard } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const x = useMotionValue(0);
  const rotate = useTransform(x, [-220, 220], [-10, 10]);
  const likeOpacity = useTransform(x, [30, 140], [0, 1]);
  const passOpacity = useTransform(x, [-140, -30], [1, 0]);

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
      const idempotencyKey = crypto.randomUUID();
      advance();

      const result = await likeUser({
        targetId: card.userId,
        note: noteText,
        idempotencyKey,
      });

      if (!result.ok) {
        setNotice(result.message);
        return;
      }
      if (result.data.matched && result.data.matchId) {
        setMatch({ matchId: result.data.matchId, card });
        if (typeof navigator !== "undefined" && "vibrate" in navigator) {
          navigator.vibrate?.(24);
        }
      }
    },
    [advance, current],
  );

  const pass = useCallback(async () => {
    if (!current) return;
    const card = current;
    advance();
    const result = await passUser({
      targetId: card.userId,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!result.ok) setNotice(result.message);
  }, [advance, current]);

  // Prefetch the next batch before the deck runs dry.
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

  if (!current) {
    return (
      <>
        <EmptyState
          icon={<Compass size={28} strokeWidth={1.5} aria-hidden />}
          title={loadingMore ? "Finding more people…" : "That's everyone for now"}
          body={
            loadingMore
              ? "Your campus and metro, refreshed."
              : "No one new in your metro right now. Widen your age range in Profile, or come back tonight — people usually join after class."
          }
          action={
            <div className="flex flex-col gap-2">
              <Link
                href="/settings"
                className="border-line text-ink flex h-11 items-center justify-center rounded-full border px-5 text-sm"
              >
                Adjust my filters
              </Link>
              <Link
                href="/matches"
                className="text-muted text-sm underline underline-offset-4"
              >
                See your matches
              </Link>
            </div>
          }
        />
        {match ? (
          <Sheet open onClose={() => setMatch(null)} title="It's a match!">
            <MatchBody match={match} onClose={() => setMatch(null)} />
          </Sheet>
        ) : null}
      </>
    );
  }

  return (
    <div className="pt-safe flex flex-1 flex-col px-4">
      <header className="flex items-center justify-between py-3">
        <div>
          <p className="text-muted text-xs">Swipe · or use the buttons</p>
          <h1 className="text-lg font-bold">Hey {firstName(viewerName)} 👋</h1>
        </div>
        <button
          type="button"
          onClick={() => setSafetyOpen(true)}
          aria-label="Report or block this profile"
          className="text-muted hover:text-ink grid size-10 place-items-center rounded-full"
        >
          <Flag size={18} aria-hidden />
        </button>
      </header>

      {notice ? (
        <p
          role="alert"
          className="bg-danger/10 text-danger mb-3 rounded-xl px-3 py-2 text-xs"
        >
          {notice}
        </p>
      ) : null}

      <div className="relative mx-auto aspect-[4/5] w-full max-w-[400px] flex-1">
        {next ? (
          <div className="bg-surface absolute inset-0 scale-[0.97] overflow-hidden rounded-[var(--radius-sheet)] opacity-70">
            <CardBody card={next} photoIndex={0} onPhoto={() => undefined} />
          </div>
        ) : null}

        <motion.div
          key={current.userId}
          drag="x"
          dragConstraints={{ left: 0, right: 0 }}
          dragElastic={0.7}
          style={{ x, rotate }}
          onDragEnd={(_, info) => {
            if (info.offset.x > 120) void like();
            else if (info.offset.x < -120) void pass();
            else x.set(0);
          }}
          className="bg-surface absolute inset-0 touch-pan-y overflow-hidden rounded-[var(--radius-sheet)] shadow-[0_18px_40px_rgba(0,0,0,0.45)]"
        >
          <CardBody
            card={current}
            photoIndex={photoIndex}
            onPhoto={(delta) =>
              setPhotoIndex((value) => {
                const total = current.photos.length;
                if (total <= 1) return 0;
                return (value + delta + total) % total;
              })
            }
          />
          <motion.span
            style={{ opacity: likeOpacity }}
            className="border-success text-success absolute top-6 left-5 -rotate-12 rounded-lg border-2 px-3 py-1 text-lg font-bold"
          >
            LIKE
          </motion.span>
          <motion.span
            style={{ opacity: passOpacity }}
            className="border-danger text-danger absolute top-6 right-5 rotate-12 rounded-lg border-2 px-3 py-1 text-lg font-bold"
          >
            PASS
          </motion.span>
        </motion.div>
      </div>

      <div className="flex items-center justify-center gap-5 py-5">
        <button
          type="button"
          onClick={() => void pass()}
          aria-label={`Pass on ${current.name}`}
          className="border-line text-muted grid size-16 place-items-center rounded-full border bg-transparent active:scale-95"
        >
          <X size={26} aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => setNoteOpen(true)}
          aria-label={`Send ${current.name} a First Note`}
          className="border-line text-ink grid size-12 place-items-center rounded-full border bg-transparent active:scale-95"
        >
          <Send size={18} aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => void like()}
          aria-label={`Like ${current.name}`}
          className="bg-accent text-canvas grid size-16 place-items-center rounded-full active:scale-95"
        >
          <Heart size={26} aria-hidden />
        </button>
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
            className="bg-raised border-line focus:border-accent rounded-xl border px-4 py-3 text-base focus:outline-none"
            placeholder="Your Spotify wrapped says you only listen to one song…"
          />
          <p className="text-disabled text-right text-xs">{note.length}/140</p>
          <Button
            fullWidth
            disabled={note.trim().length === 0}
            onClick={() => {
              setNoteOpen(false);
              const text = note.trim();
              setNote("");
              void like(text);
            }}
          >
            Send with my like
          </Button>
        </div>
      </Sheet>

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
  return (
    <div className="flex flex-col gap-4">
      <p className="text-muted text-sm">
        {match.card.name} liked you too. Nobody has to make the first move… but someone
        should.
      </p>
      {match.card.photos[0] ? (
        <div className="relative mx-auto aspect-[4/5] w-40 overflow-hidden rounded-2xl">
          <Image
            src={match.card.photos[0]}
            alt={match.card.name}
            fill
            sizes="160px"
            className="object-cover"
          />
        </div>
      ) : null}
      <Link
        href={`/chat/${match.matchId}`}
        className="bg-accent text-canvas flex h-12 items-center justify-center rounded-full font-semibold"
        onClick={onClose}
      >
        Say hi to {firstName(match.card.name)}
      </Link>
      <Button variant="ghost" fullWidth onClick={onClose}>
        Keep swiping
      </Button>
    </div>
  );
}
