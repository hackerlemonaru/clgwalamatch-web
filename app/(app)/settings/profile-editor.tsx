"use client";

import { motion } from "framer-motion";
import {
  ArrowUpRight,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronRight,
  Cigarette,
  Dumbbell,
  Eye,
  Gamepad2,
  GraduationCap,
  HelpCircle,
  Lock,
  LogOut,
  MapPin,
  MoreHorizontal,
  PawPrint,
  Plus,
  Ruler,
  Shield,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  Target,
  Trash2,
  Wine,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { BannerPicker } from "@/components/app/banner-picker";
import { PhotoUploader } from "@/components/app/photo-uploader";
import { RangeSlider } from "@/components/ui/range-slider";
import { SelectField } from "@/components/ui/select-field";
import { Sheet } from "@/components/ui/sheet";
import { authClient } from "@/lib/auth/client";
import { haptic } from "@/lib/haptics";
import { PROMPT_QUESTIONS, type ProfilePromptValue } from "@/lib/profile/prompts";
import { promptAnswerError } from "@/lib/profile/prompt-validation";
import type { BlockedPerson, OwnProfile, ProfilePulse } from "@/lib/social/queries";
import { deleteAccount } from "@/server/actions/account";
import { unblockUser } from "@/server/actions/discovery";
import { updateProfile } from "@/server/actions/profile";

const INTENTS = [
  { value: "dating", label: "Dating" },
  { value: "friends", label: "Friends" },
  { value: "see-where-it-goes", label: "Both" },
] as const;

type Intent = (typeof INTENTS)[number]["value"];

const LIVING_OPTIONS = ["Hostel", "PG", "Day scholar", "With family"] as const;
const YEARS = [
  { value: "1", label: "Year 1" },
  { value: "2", label: "Year 2" },
  { value: "3", label: "Year 3" },
  { value: "4", label: "Year 4" },
  { value: "5", label: "Passout" },
] as const;

const LIFESTYLE: {
  key: string;
  label: string;
  options: string[];
  icon: typeof Wine;
  hue: string;
}[] = [
  {
    key: "drinking",
    label: "Drinking",
    options: ["Never", "Socially", "Often"],
    icon: Wine,
    hue: "255, 122, 150",
  },
  {
    key: "smoking",
    label: "Smoking",
    options: ["Never", "Socially", "Often"],
    icon: Cigarette,
    hue: "255, 179, 107",
  },
  {
    key: "workout",
    label: "Workout",
    options: ["Never", "Sometimes", "Daily"],
    icon: Dumbbell,
    hue: "74, 208, 164",
  },
  {
    key: "pets",
    label: "Pets",
    options: ["Have one", "Love them", "No thanks"],
    icon: PawPrint,
    hue: "178, 140, 255",
  },
];

const INTEREST_TILES = [
  { label: "Cricket", icon: "🏏" },
  { label: "Badminton", icon: "🏸" },
  { label: "Music", icon: "🎧" },
  { label: "Movies", icon: "🎬" },
  { label: "Reading", icon: "📚" },
  { label: "Coding", icon: "💻" },
  { label: "Gym", icon: "🏋️" },
  { label: "Travel", icon: "🧭" },
  { label: "Food", icon: "🍜" },
  { label: "Photography", icon: "📷" },
  { label: "Art", icon: "🎨" },
  { label: "Dance", icon: "💃" },
  { label: "Chai", icon: "☕" },
  { label: "Standup", icon: "🎤" },
  { label: "Chess", icon: "♟️" },
  { label: "Gaming", icon: "🎮" },
] as const;

const GAME_TILES = [
  "Valorant",
  "BGMI",
  "FC Mobile",
  "Chess",
  "Ludo",
  "Free Fire",
  "COD Mobile",
  "GTA SA",
  "Elden Ring",
] as const;

type SheetKey =
  | "living"
  | "height"
  | "course"
  | "year"
  | "connections"
  | "hometown"
  | "bio"
  | "prompt"
  | "interest"
  | "games"
  | null;

function capitalise(name: string) {
  return name
    .split(" ")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(" ");
}

/** 1 → 1st, 2 → 2nd, 4 → 4th. Enough for a semester. */
function ordinal(value: number) {
  const tens = value % 100;
  if (tens >= 11 && tens <= 13) return `${value}th`;
  return `${value}${["th", "st", "nd", "rd"][value % 10] ?? "th"}`;
}

export function ProfileEditor({
  profile,
  blocked,
  pulse,
}: {
  profile: OwnProfile;
  blocked: BlockedPerson[];
  pulse: ProfilePulse;
}) {
  const router = useRouter();

  const [bio, setBio] = useState(profile.bio ?? "");
  const [year, setYear] = useState(profile.year ? String(profile.year) : "");
  const [branch, setBranch] = useState(profile.branch ?? "");
  const [height, setHeight] = useState<number | null>(profile.heightCm);
  const [living, setLiving] = useState(profile.living ?? "");
  const [intent, setIntent] = useState<Intent>(profile.lookingFor as Intent);
  const [ageMin, setAgeMin] = useState(profile.ageMin);
  const [ageMax, setAgeMax] = useState(profile.ageMax);
  const [prompts, setPrompts] = useState<ProfilePromptValue[]>(profile.prompts);
  const [hometown, setHometown] = useState(profile.hometown ?? "");
  const [interests, setInterests] = useState<string[]>(profile.interests);
  const [games, setGames] = useState<string[]>(profile.games ?? []);
  const [lifestyle, setLifestyle] = useState<Record<string, string>>(
    profile.lifestyle ?? {},
  );

  const [sheet, setSheet] = useState<SheetKey>(null);
  const [promptIndex, setPromptIndex] = useState<number | null>(null);
  const [newInterest, setNewInterest] = useState("");
  const [addingInterest, setAddingInterest] = useState(false);

  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const [basicsOpen, setBasicsOpen] = useState(true);
  const [lifestyleOpen, setLifestyleOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [blockedList] = useState(blocked);
  const [savingIntent, setSavingIntent] = useState(false);

  const cover = profile.photos[0]?.url ?? null;

  function flashSaved(key: string) {
    setSavedKey(key);
    window.setTimeout(
      () => setSavedKey((current) => (current === key ? null : current)),
      1500,
    );
  }

  async function saveField(key: string, patch: Parameters<typeof updateProfile>[0]) {
    const result = await updateProfile(patch);
    if (!result.ok) {
      setStatus({ kind: "error", text: result.message });
      return false;
    }
    setStatus(null);
    flashSaved(key);
    return true;
  }

  const completeness = useMemo(() => {
    const checks = [
      profile.photos.length > 0,
      Boolean(bio.trim()),
      prompts.length >= 3,
      Boolean(year),
      Boolean(branch.trim()),
      Boolean(profile.collegeName),
      Boolean(hometown.trim()),
      Boolean(height),
      Boolean(living),
      interests.length > 0,
    ];
    return Math.round((checks.filter(Boolean).length / checks.length) * 100);
  }, [
    profile.photos.length,
    profile.collegeName,
    bio,
    prompts,
    year,
    branch,
    hometown,
    height,
    living,
    interests,
  ]);

  const nextStep = !profile.photos.length
    ? "One clear photo does more than any other field here."
    : prompts.length < 3
      ? `Add ${3 - prompts.length} more prompt${3 - prompts.length === 1 ? "" : "s"} — they are what people reply to.`
      : !bio.trim()
        ? "Write one line that isn't your branch and year."
        : !hometown.trim()
          ? "Add your hometown: it gives people an easy first message."
          : !height
            ? "Height is optional, but it fills out your card."
            : !living
              ? "Hostel, PG or day scholar — one tap."
              : !interests.length
                ? "Pick a few interests so people have an opener."
                : "Your profile is doing the work. Go reply to someone.";

  const basicsFilled = [year, branch, living, hometown, height].filter((value) =>
    typeof value === "number" ? value > 0 : Boolean(value && String(value).trim()),
  ).length;
  const lifestyleFilled = Object.values(lifestyle).filter(Boolean).length;

  async function savePrompts(next: ProfilePromptValue[]) {
    const result = await updateProfile({ prompts: next });
    if (!result.ok) {
      setStatus({ kind: "error", text: result.message });
      return;
    }
    setPrompts(next);
    setSheet(null);
    setPromptIndex(null);
    flashSaved("prompts");
    router.refresh();
  }

  async function toggleInterest(label: string) {
    const active = interests.includes(label);
    if (!active && interests.length >= 8) return;
    const next = active
      ? interests.filter((item) => item !== label)
      : [...interests, label];
    setInterests(next);
    await saveField("interests", { interests: next });
  }

  async function addInterest() {
    const value = newInterest.trim().slice(0, 24);
    if (!value || interests.length >= 8 || interests.includes(value)) return;
    const next = [...interests, value];
    setInterests(next);
    setNewInterest("");
    setAddingInterest(false);
    await saveField("interests", { interests: next });
  }

  async function toggleGame(label: string) {
    const active = games.includes(label);
    if (!active && games.length >= 4) return;
    const next = active ? games.filter((item) => item !== label) : [...games, label];
    setGames(next);
    await saveField("games", { games: next });
  }

  async function unblock(userId: string) {
    await unblockUser({ targetId: userId });
    router.refresh();
  }

  async function confirmDelete() {
    setDeleting(true);
    const result = await deleteAccount();
    if (!result.ok) {
      setDeleting(false);
      setStatus({ kind: "error", text: result.message });
      return;
    }
    await authClient.signOut();
    router.replace("/");
    router.refresh();
  }

  const yearLabel = year
    ? (YEARS.find((item) => item.value === year)?.label ?? `Year ${year}`)
    : null;

  // "Christ University · BE — 4th sem", built only from what he has filled in.
  const courseLine = [
    branch.trim(),
    year && Number(year) <= 5 ? `${ordinal(Number(year))} sem` : null,
  ]
    .filter(Boolean)
    .join(" — ");
  const subline = [profile.collegeName, courseLine].filter(Boolean).join(" · ");

  return (
    <div className="relative flex flex-col gap-3.5 px-3">
      <section className="relative -mx-3">
        <div className="relative">
          <BannerPicker
            initialUrl={profile.banner}
            fallback={
              <>
                {cover ? (
                  <Image
                    src={cover}
                    alt=""
                    fill
                    sizes="430px"
                    className="scale-110 object-cover opacity-60 blur-[2px]"
                  />
                ) : null}
                <div className="aurora absolute inset-0" />
              </>
            }
          />
          {/* A little ember light from above, then the canvas itself at the
              bottom edge, so the avatar and name melt into the page instead of
              sitting on a hard cut. */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(90%_60%_at_50%_-10%,rgba(255,179,107,0.15),transparent_70%)]"
          />
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-[var(--color-canvas)] via-[var(--color-canvas)]/85 to-transparent"
          />
        </div>

        <div
          className="absolute inset-x-0 top-0 z-10 flex items-center justify-between px-4"
          style={{ paddingTop: "calc(0.4rem + var(--safe-top))" }}
        >
          <span className="rounded-full border border-white/20 bg-black/35 px-3 py-1 text-[9.5px] font-extrabold tracking-[0.16em] text-white/85 uppercase backdrop-blur-md">
            Your profile
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                haptic("tap");
                setPreviewOpen(true);
              }}
              aria-label="Preview your card"
              className="tap grid size-9 place-items-center rounded-full border border-white/20 bg-black/35 text-white/90 backdrop-blur-md"
            >
              <Eye size={16} aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => setMoreOpen(true)}
              aria-label="More options"
              className="tap grid size-9 place-items-center rounded-full border border-white/20 bg-black/35 text-white/90 backdrop-blur-md"
            >
              <MoreHorizontal size={17} aria-hidden />
            </button>
          </div>
        </div>

        <div className="relative z-[1] -mt-[46px] px-4">
          <div className="flex items-end gap-3">
            <button
              type="button"
              onClick={() => {
                haptic("tap");
                setPreviewOpen(true);
              }}
              className="tap raise-press relative size-[78px] shrink-0 rounded-full"
              aria-label="Preview your card"
            >
              {/* 1.5px of warm gradient standing in for a ring. */}
              <span
                aria-hidden
                className="absolute inset-0 rounded-full"
                style={{
                  backgroundImage:
                    "linear-gradient(150deg, color-mix(in oklab, var(--color-accent) 65%, transparent), color-mix(in oklab, var(--color-ember) 55%, transparent))",
                }}
              />
              <span className="absolute inset-[1.5px] overflow-hidden rounded-full bg-[var(--color-surface)] shadow-[0_10px_24px_rgba(0,0,0,0.5)]">
                {cover ? (
                  <Image
                    src={cover}
                    alt={profile.name}
                    fill
                    sizes="78px"
                    className="object-cover"
                  />
                ) : (
                  <span className="text-muted grid size-full place-items-center text-[20px] font-bold">
                    {profile.name.slice(0, 1)}
                  </span>
                )}
              </span>
            </button>

            <div className="mb-1.5 min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <h1 className="font-display flex min-w-0 flex-1 items-center gap-1.5 text-[24px] leading-none font-extrabold tracking-[-0.035em]">
                  <span className="truncate">{capitalise(profile.name)}</span>
                  <ShieldCheck
                    size={16}
                    className="shrink-0 text-[var(--color-success)]"
                    aria-label="Verified"
                  />
                </h1>
                <span className="text-accent-soft bg-accent-deep/18 border-accent-deep/35 shrink-0 rounded-full border px-2 py-0.5 text-[9.5px] font-extrabold">
                  18+
                </span>
              </div>
              <p className="text-muted mt-1.5 truncate text-[12.5px]">
                {subline || "Add your course and college"}
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Icon + value chips. Three taps people actually use; everything else
          lives in Basics below. */}
      <div className="no-scrollbar -mx-3 flex gap-2.5 overflow-x-auto px-3 pb-1">
        <Chip
          icon={<Ruler size={11} aria-hidden />}
          label="Height"
          value={height ? `${height} cm` : ""}
          onClick={() => {
            haptic("tap");
            setSheet("height");
          }}
          saved={savedKey === "height"}
        />
        <Chip
          icon={<CalendarDays size={11} aria-hidden />}
          label="Year"
          value={yearLabel ?? ""}
          onClick={() => {
            haptic("tap");
            setSheet("year");
          }}
          saved={savedKey === "year"}
        />
        <Chip
          icon={<Target size={11} aria-hidden />}
          label="Looking for"
          value={INTENTS.find((item) => item.value === intent)?.label ?? ""}
          onClick={() => {
            haptic("tap");
            setSheet("connections");
          }}
          saved={savedKey === "connections"}
        />
      </div>

      <section
        className="raise rise p-4"
        style={{ "--rise-delay": "0ms" } as React.CSSProperties}
      >
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-[10.5px] font-extrabold tracking-[0.18em] uppercase">
            Profile strength
          </p>
          <p className="text-accent text-[15px] font-extrabold tabular-nums">
            {completeness}%
          </p>
        </div>
        <div
          role="progressbar"
          aria-label="Profile strength"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={completeness}
          className="strength-track mt-2.5"
        >
          <span
            className="strength-fill"
            style={{ "--value": `${completeness}%` } as React.CSSProperties}
          >
            <span aria-hidden className="strength-shine" />
          </span>
        </div>
        <p className="text-muted mt-2.5 text-[11.5px] leading-snug">{nextStep}</p>
      </section>

      <PulseCard pulse={pulse} />

      <section
        className="rise flex flex-col gap-2 px-1"
        style={{ "--rise-delay": "180ms" } as React.CSSProperties}
      >
        <h3 className="text-muted text-[10.5px] font-extrabold tracking-[0.18em] uppercase">
          About you
        </h3>
        <button
          type="button"
          onClick={() => {
            haptic("tap");
            setSheet("bio");
          }}
          className="tap block text-left"
        >
          <p className="text-[16px] leading-[1.55] text-[var(--color-ink)]">
            {bio || (
              <span className="text-disabled">
                Write one line that isn&apos;t your branch.
              </span>
            )}
          </p>
          <span className="text-accent-soft mt-1.5 inline-flex items-center gap-0.5 text-[11px] font-bold">
            {bio ? "Edit your line" : "Add your line"}
            <ChevronRight size={12} aria-hidden />
          </span>
        </button>
      </section>

      <PhotoUploader
        initial={profile.photos.map((photo) => ({ id: photo.id, url: photo.url }))}
        max={5}
        layout="strip"
        hint={
          profile.photos.length === 0
            ? "add photos — your chai face counts"
            : profile.photos.length < 3
              ? "add 1–2 more — action shots get 2× more matches"
              : undefined
        }
      />

      <section className="card flex flex-col gap-3 p-4">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-[11px] font-bold tracking-[0.14em] text-[var(--color-ink)]/75 uppercase">
            <Sparkles size={12} className="text-accent" aria-hidden /> My prompts
          </h3>
          <span className="text-muted rounded-full bg-[color-mix(in_oklab,var(--color-raised)_55%,transparent)] px-2 py-0.5 text-[10.5px] font-bold">
            {prompts.length}/3
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2">
          {prompts.map((prompt, index) => (
            <button
              key={`${prompt.question}-${index}`}
              type="button"
              onClick={() => {
                setPromptIndex(index);
                setSheet("prompt");
              }}
              className="tap flex min-h-[104px] flex-col gap-1.5 rounded-2xl border border-[color-mix(in_oklab,var(--color-line)_70%,transparent)] bg-[color-mix(in_oklab,var(--color-raised)_45%,transparent)] p-3 text-left"
            >
              <span className="text-muted text-[8.5px] font-bold tracking-[0.1em] uppercase">
                {prompt.question}
              </span>
              <span
                className="line-clamp-3 text-[15px] leading-snug"
                style={{
                  fontFamily: "Georgia, 'Times New Roman', serif",
                  fontWeight: 700,
                }}
              >
                {prompt.answer}
              </span>
            </button>
          ))}
          {prompts.length < 3 ? (
            <button
              type="button"
              onClick={() => {
                setPromptIndex(null);
                setSheet("prompt");
              }}
              className="tap flex min-h-[104px] flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-[var(--color-line)] text-[11px] font-bold text-[var(--color-muted)]"
            >
              <Plus size={16} aria-hidden />
              Add prompt
            </button>
          ) : null}
        </div>
      </section>

      <section className="card flex flex-col overflow-hidden">
        <AccordionHeader
          title="Basics"
          count={`${basicsFilled}/5`}
          open={basicsOpen}
          onToggle={() => setBasicsOpen((value) => !value)}
        />
        {basicsOpen ? (
          <div className="flex flex-col divide-y divide-[color-mix(in_oklab,var(--color-line)_50%,transparent)] border-t border-[color-mix(in_oklab,var(--color-line)_60%,transparent)]">
            <BasicRow label="Year" value={yearLabel} onClick={() => setSheet("year")} />
            <BasicRow label="Branch" value={branch} onClick={() => setSheet("course")} />
            <BasicRow
              label="Living in"
              value={living}
              onClick={() => setSheet("living")}
            />
            <BasicRow
              label="Hometown"
              value={hometown}
              onClick={() => setSheet("hometown")}
            />
            <BasicRow
              label="Height"
              value={height ? `${height} cm` : null}
              onClick={() => setSheet("height")}
            />
          </div>
        ) : null}
      </section>

      <section className="card flex flex-col overflow-hidden">
        <AccordionHeader
          title="Lifestyle"
          count={`${lifestyleFilled}/4`}
          open={lifestyleOpen}
          onToggle={() => setLifestyleOpen((value) => !value)}
        />
        {lifestyleOpen ? (
          <div className="flex flex-col gap-2.5 border-t border-[color-mix(in_oklab,var(--color-line)_60%,transparent)] p-3">
            {LIFESTYLE.map((row) => {
              const Icon = row.icon;
              const selected = lifestyle[row.key] ?? "";
              return (
                <div key={row.key}>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden
                        className="grid size-[22px] shrink-0 place-items-center rounded-full border"
                        style={{
                          backgroundColor: `rgba(${row.hue}, 0.12)`,
                          borderColor: `rgba(${row.hue}, 0.22)`,
                          color: `rgb(${row.hue})`,
                        }}
                      >
                        <Icon size={11} />
                      </span>
                      <span className="text-[12px] font-semibold">{row.label}</span>
                    </span>
                    <span className="text-disabled text-[10px] font-semibold">
                      {selected || "Not set"}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1 rounded-xl border border-[color-mix(in_oklab,var(--color-line)_50%,transparent)] bg-[color-mix(in_oklab,var(--color-canvas)_70%,transparent)] p-1">
                    {row.options.map((option) => {
                      const active = selected === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          onClick={() => {
                            const next = {
                              ...lifestyle,
                              [row.key]: active ? "" : option,
                            };
                            setLifestyle(next);
                            void saveField("lifestyle", { lifestyle: next });
                          }}
                          aria-pressed={active}
                          className={[
                            "tap relative h-9 touch-manipulation overflow-hidden rounded-[8px] text-[11px] font-semibold select-none",
                            active ? "text-ink" : "text-muted",
                          ].join(" ")}
                        >
                          {active ? (
                            <motion.span
                              layoutId={`lifestyle-${row.key}`}
                              transition={{ type: "spring", stiffness: 520, damping: 38 }}
                              className="absolute inset-0 rounded-[8px] border"
                              style={{
                                backgroundImage: `linear-gradient(140deg, rgba(${row.hue}, 0.30), rgba(${row.hue}, 0.08))`,
                                borderColor: `rgba(${row.hue}, 0.34)`,
                              }}
                            />
                          ) : null}
                          <span className="relative z-10">{option}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>

      <section className="card flex flex-col gap-3 p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-[11px] font-bold tracking-[0.14em] text-[var(--color-ink)]/75 uppercase">
            Interests
          </h3>
          <span className="text-muted rounded-full bg-[color-mix(in_oklab,var(--color-raised)_55%,transparent)] px-2 py-0.5 text-[10.5px] font-bold">
            {interests.length}/8
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {INTEREST_TILES.map((tile) => (
            <Tile
              key={tile.label}
              icon={tile.icon}
              label={tile.label}
              active={interests.includes(tile.label)}
              onClick={() => void toggleInterest(tile.label)}
            />
          ))}
          {interests
            .filter((interest) => !INTEREST_TILES.some((tile) => tile.label === interest))
            .map((interest) => (
              <Tile
                key={interest}
                icon="✦"
                label={interest}
                active
                onClick={() => void toggleInterest(interest)}
              />
            ))}
          {addingInterest ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void addInterest();
              }}
              className="flex items-center gap-1"
            >
              <input
                autoFocus
                value={newInterest}
                onChange={(event) => setNewInterest(event.target.value.slice(0, 24))}
                placeholder="one word"
                className="h-[58px] w-[86px] rounded-xl border border-[var(--color-line)] bg-[color-mix(in_oklab,var(--color-raised)_45%,transparent)] px-2 text-[11px] focus:outline-none"
              />
            </form>
          ) : interests.length < 8 ? (
            <button
              type="button"
              onClick={() => setAddingInterest(true)}
              className="tap flex h-[58px] w-[64px] flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-[var(--color-line)] text-[9px] font-semibold text-[var(--color-muted)]"
            >
              <Plus size={14} aria-hidden />
              Your own
            </button>
          ) : null}
        </div>
        <p className="text-disabled text-[10px]">
          Optional. Any one counts as a filled profile.
        </p>
      </section>

      <section className="card flex flex-col gap-3 p-4">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-[11px] font-bold tracking-[0.14em] text-[var(--color-ink)]/75 uppercase">
            <Gamepad2 size={12} aria-hidden /> Games you play
          </h3>
          <span className="text-muted rounded-full bg-[color-mix(in_oklab,var(--color-raised)_55%,transparent)] px-2 py-0.5 text-[10.5px] font-bold">
            {games.length}/4
          </span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {GAME_TILES.map((game) => {
            const active = games.includes(game);
            return (
              <button
                key={game}
                type="button"
                aria-pressed={active}
                onClick={() => void toggleGame(game)}
                className={[
                  "tap h-9 rounded-full border px-3 text-[11.5px] font-semibold",
                  active
                    ? "border-accent/40 bg-accent/16 text-ink"
                    : "text-muted border-[var(--color-line)] bg-[color-mix(in_oklab,var(--color-raised)_40%,transparent)]",
                ].join(" ")}
              >
                {game}
              </button>
            );
          })}
        </div>
        <p className="text-disabled text-[10px]">
          Optional, max four. Someone will challenge you.
        </p>
      </section>

      <section className="card flex flex-col gap-3 p-4">
        <h3 className="flex items-center gap-2 text-[11px] font-bold tracking-[0.14em] text-[var(--color-ink)]/75 uppercase">
          <SlidersHorizontal size={12} aria-hidden /> Who you see
        </h3>
        <RangeSlider
          min={18}
          max={Math.max(45, ageMax)}
          value={[ageMin, ageMax]}
          onChange={([nextMin, nextMax]) => {
            setAgeMin(nextMin);
            setAgeMax(nextMax);
          }}
          label="Age range"
          ticks={[21, 25, 30, 35, 40]}
        />
        <div className="grid grid-cols-3 gap-1 rounded-full border border-[color-mix(in_oklab,var(--color-line)_70%,transparent)] bg-[color-mix(in_oklab,var(--color-raised)_40%,transparent)] p-1">
          {INTENTS.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={async () => {
                setIntent(option.value);
                setSavingIntent(true);
                await saveField("connections", { lookingFor: option.value });
                setSavingIntent(false);
              }}
              aria-pressed={intent === option.value}
              className={[
                "tap h-9 rounded-full border text-[12px] font-semibold",
                intent === option.value
                  ? "border-accent/30 bg-accent/18 text-ink"
                  : "text-muted border-transparent",
              ].join(" ")}
            >
              {option.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() =>
            void saveField("age", { ageMin, ageMax: Math.max(ageMax, ageMin) })
          }
          className="text-muted tap h-9 rounded-full border border-[var(--color-line)] text-[11.5px] font-bold"
        >
          {savedKey === "age" ? "Saved ✓" : savingIntent ? "Saving…" : "Save age range"}
        </button>
      </section>

      <section id="blocked" className="card flex scroll-mt-24 flex-col gap-3 p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-[11px] font-bold tracking-[0.14em] text-[var(--color-ink)]/75 uppercase">
            Blocked
          </h3>
          <span className="text-muted rounded-full bg-[color-mix(in_oklab,var(--color-raised)_55%,transparent)] px-2 py-0.5 text-[10.5px] font-bold">
            {blockedList.length}
          </span>
        </div>
        {blockedList.length === 0 ? (
          <p className="text-disabled text-[12px]">Nobody blocked. Good.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {blockedList.map((person) => (
              <li
                key={person.userId}
                className="flex items-center justify-between rounded-xl border border-[color-mix(in_oklab,var(--color-line)_70%,transparent)] px-3 py-2 text-[13px]"
              >
                <span className="truncate">{person.name}</span>
                <button
                  type="button"
                  onClick={() => void unblock(person.userId)}
                  className="text-muted shrink-0 text-[11px] font-semibold underline underline-offset-2"
                >
                  Unblock
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="flex flex-col gap-2 px-1">
        <Link
          href="/legal/guidelines"
          className="tap flex h-12 items-center justify-between rounded-2xl px-1 text-[13px] font-semibold"
        >
          Community guidelines{" "}
          <ChevronRight size={16} className="text-muted" aria-hidden />
        </Link>
        <Link
          href="/legal/privacy"
          className="tap flex h-12 items-center justify-between rounded-2xl px-1 text-[13px] font-semibold"
        >
          Privacy &amp; your data{" "}
          <ChevronRight size={16} className="text-muted" aria-hidden />
        </Link>
        <p className="text-disabled px-1 text-[10px]">
          {profile.email} · clgwalamatch is 18+ only. Deleting your account is permanent.
        </p>
      </div>

      {status ? (
        <p
          role="status"
          className={[
            "rounded-xl px-4 py-3 text-[12px]",
            status.kind === "ok"
              ? "bg-success/10 text-success"
              : "bg-danger/10 text-danger",
          ].join(" ")}
        >
          {status.text}
        </p>
      ) : null}

      <p className="text-disabled flex min-h-[18px] items-center justify-center gap-1.5 pb-1 text-[10.5px]">
        {savedKey ? (
          <>
            <Check size={11} aria-hidden /> Saved
          </>
        ) : null}
      </p>

      {/* --- sheets ------------------------------------------------------- */}

      <Sheet open={sheet === "living"} onClose={() => setSheet(null)} title="Living in">
        <Segmented
          options={LIVING_OPTIONS.map((option) => ({ value: option, label: option }))}
          value={living}
          onPick={(value) => {
            const next = living === value ? "" : value;
            setLiving(next);
            void saveField("living", { living: next || null }).then((okay) => {
              if (okay) setSheet(null);
            });
          }}
        />
      </Sheet>

      <Sheet open={sheet === "height"} onClose={() => setSheet(null)} title="Height">
        <div className="flex flex-col gap-4 pb-2">
          <p className="text-center text-[28px] font-extrabold tabular-nums">
            {height ?? 172}
            <span className="text-muted ml-1 text-[13px] font-semibold">cm</span>
          </p>
          <input
            type="range"
            min={130}
            max={230}
            step={1}
            value={height ?? 172}
            onChange={(event) => setHeight(Number(event.target.value))}
            onPointerUp={() => void saveField("height", { heightCm: height })}
            onKeyUp={() => void saveField("height", { heightCm: height })}
            className="h-11 w-full touch-manipulation accent-[var(--color-accent)]"
            aria-label="Height in centimetres"
          />
          <div className="flex justify-between px-1 text-[10px] font-semibold text-[var(--color-disabled)]">
            <span>130</span>
            <span>230</span>
          </div>
        </div>
      </Sheet>

      <Sheet open={sheet === "course"} onClose={() => setSheet(null)} title="Course">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void saveField("branch", { branch }).then((okay) => {
              if (okay) setSheet(null);
            });
          }}
          className="flex flex-col gap-3 pb-2"
        >
          <input
            list="course-options"
            value={branch}
            onChange={(event) => setBranch(event.target.value.slice(0, 60))}
            placeholder="CSE"
            className={inputClass}
          />
          <datalist id="course-options">
            {["CSE", "ECE", "EE", "IT", "ME", "CIVIL", "MBA", "BBA", "OTHER"].map(
              (course) => (
                <option key={course} value={course} />
              ),
            )}
          </datalist>
          <div className="flex flex-wrap gap-1.5">
            {["CSE", "ECE", "EE", "IT", "ME", "CIVIL", "MBA", "BBA"].map((course) => (
              <button
                key={course}
                type="button"
                onClick={() => setBranch(course)}
                className="tap h-8 rounded-full border border-[var(--color-line)] bg-[color-mix(in_oklab,var(--color-raised)_40%,transparent)] px-3 text-[11.5px] font-semibold"
              >
                {course}
              </button>
            ))}
          </div>
          <button
            type="submit"
            className="accent-gradient text-canvas h-11 rounded-full text-[13px] font-bold"
          >
            Save
          </button>
        </form>
      </Sheet>

      <Sheet open={sheet === "year"} onClose={() => setSheet(null)} title="Year">
        <Segmented
          options={YEARS.map((option) => ({ value: option.value, label: option.label }))}
          value={year}
          columns={2}
          onPick={(value) => {
            setYear(value);
            void saveField("year", { year: value ? Number(value) : null }).then(
              (okay) => {
                if (okay) setSheet(null);
              },
            );
          }}
        />
      </Sheet>

      <Sheet
        open={sheet === "connections"}
        onClose={() => setSheet(null)}
        title="Connections"
      >
        <Segmented
          options={INTENTS.map((option) => ({
            value: option.value,
            label: option.label,
          }))}
          value={intent}
          onPick={(value) => {
            const next = value as Intent;
            setIntent(next);
            void saveField("connections", { lookingFor: next }).then((okay) => {
              if (okay) setSheet(null);
            });
          }}
        />
      </Sheet>

      <Sheet open={sheet === "hometown"} onClose={() => setSheet(null)} title="Hometown">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void saveField("hometown", { hometown: hometown || null }).then((okay) => {
              if (okay) setSheet(null);
            });
          }}
          className="flex flex-col gap-3 pb-2"
        >
          <div className="relative">
            <MapPin
              size={15}
              className="text-muted pointer-events-none absolute top-1/2 left-4 -translate-y-1/2"
              aria-hidden
            />
            <input
              autoFocus
              value={hometown}
              onChange={(event) => setHometown(event.target.value.slice(0, 40))}
              placeholder="Where you're from"
              className={`${inputClass} pl-11`}
            />
          </div>
          <button
            type="submit"
            className="accent-gradient text-canvas h-11 rounded-full text-[13px] font-bold"
          >
            Save
          </button>
        </form>
      </Sheet>

      <Sheet open={sheet === "bio"} onClose={() => setSheet(null)} title="Your line">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void saveField("bio", { bio }).then((okay) => {
              if (okay) setSheet(null);
            });
          }}
          className="flex flex-col gap-3 pb-2"
        >
          <textarea
            autoFocus
            value={bio}
            onChange={(event) => setBio(event.target.value.slice(0, 240))}
            rows={4}
            placeholder="One line that isn't just your branch and year."
            className={textareaClass}
          />
          <span className="text-disabled text-right text-[10px]">{bio.length}/240</span>
          <button
            type="submit"
            className="accent-gradient text-canvas h-11 rounded-full text-[13px] font-bold"
          >
            Save
          </button>
        </form>
      </Sheet>

      <Sheet
        open={sheet === "prompt"}
        onClose={() => {
          setSheet(null);
          setPromptIndex(null);
        }}
        title="Your prompt"
      >
        <PromptSheet
          initial={prompts}
          index={promptIndex}
          onCancel={() => {
            setSheet(null);
            setPromptIndex(null);
          }}
          onSave={(next) => void savePrompts(next)}
        />
      </Sheet>

      <Sheet
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title="How you appear"
      >
        <div className="flex flex-col gap-3 pb-2">
          <div className="relative mx-auto w-full max-w-[300px] overflow-hidden rounded-[26px] border border-[var(--color-line)] bg-[var(--color-surface)]">
            <div className="relative aspect-[3/4]">
              {cover ? (
                <Image
                  src={cover}
                  alt={profile.name}
                  fill
                  sizes="300px"
                  className="object-cover"
                />
              ) : (
                <div className="aurora absolute inset-0" />
              )}
              <div className="absolute inset-0 bg-gradient-to-t from-black/92 via-black/10 to-transparent" />
              <div className="absolute inset-x-0 bottom-0 p-4">
                <p className="text-[19px] leading-tight font-extrabold text-white">
                  {capitalise(profile.name)}
                  <span className="font-medium text-white/75">
                    {profile.age ? `, ${profile.age}` : ""}
                  </span>
                </p>
                <p className="mt-0.5 text-[11px] text-white/70">
                  {[branch, year ? `Year ${year}` : null, profile.collegeName]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                {prompts[0] ? (
                  <p
                    className="mt-2 line-clamp-2 text-[11.5px] leading-snug text-white/85"
                    style={{ fontFamily: "Georgia, 'Times New Roman', serif" }}
                  >
                    {prompts[0].answer}
                  </p>
                ) : null}
              </div>
            </div>
          </div>
          <p className="text-disabled text-center text-[10.5px]">
            This is the card people see in Discover.
          </p>
          <button
            type="button"
            onClick={() => setPreviewOpen(false)}
            className="accent-gradient text-canvas h-11 rounded-full text-[13px] font-bold"
          >
            Close
          </button>
        </div>
      </Sheet>

      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title="Account">
        <div className="flex max-h-[74vh] flex-col gap-3.5 overflow-y-auto pb-2">
          <div className="flex items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--color-line)_70%,transparent)] bg-[color-mix(in_oklab,var(--color-surface)_85%,transparent)] p-3">
            <span className="relative size-11 shrink-0 overflow-hidden rounded-full bg-[var(--color-raised)]">
              {cover ? (
                <Image src={cover} alt="" fill sizes="44px" className="object-cover" />
              ) : null}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13.5px] font-bold">{profile.name}</p>
              <p className="text-muted truncate text-[11px]">{profile.email}</p>
            </div>
            <span className="bg-success/12 text-success flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[9.5px] font-bold">
              <ShieldCheck size={10} aria-hidden /> 18+
            </span>
          </div>

          <AccountGroup label="Your activity">
            <AccountRow
              icon={<Sparkles size={15} aria-hidden />}
              label="My events"
              detail="Hosting and going"
              href="/events/mine"
              onNavigate={() => setMoreOpen(false)}
            />
            <AccountRow
              icon={<GraduationCap size={15} aria-hidden />}
              label="My college"
              detail={profile.collegeName ?? "Add your college"}
              href="/onboarding"
              onNavigate={() => setMoreOpen(false)}
            />
          </AccountGroup>

          <AccountGroup label="Privacy & safety">
            <AccountRow
              icon={<Lock size={15} aria-hidden />}
              label="Security & sign-ins"
              detail="Permissions, vibration, recent logins"
              href="/settings/security"
              onNavigate={() => setMoreOpen(false)}
            />
            <AccountRow
              icon={<ShieldOff size={15} aria-hidden />}
              label="Blocked accounts"
              detail={`${blockedList.length} blocked`}
              href="/settings#blocked"
              onNavigate={() => setMoreOpen(false)}
            />
            <AccountRow
              icon={<Shield size={15} aria-hidden />}
              label="Community guidelines"
              href="/legal/guidelines"
              onNavigate={() => setMoreOpen(false)}
            />
            <AccountRow
              icon={<ShieldCheck size={15} aria-hidden />}
              label="Privacy & your data"
              href="/legal/privacy"
              onNavigate={() => setMoreOpen(false)}
            />
            <AccountRow
              icon={<Shield size={15} aria-hidden />}
              label="Terms of service"
              href="/legal/terms"
              onNavigate={() => setMoreOpen(false)}
            />
          </AccountGroup>

          <AccountGroup label="Support">
            <AccountRow
              icon={<HelpCircle size={15} aria-hidden />}
              label="Help & support"
              detail="support@clgwalamatch.app"
              href="mailto:support@clgwalamatch.app"
            />
          </AccountGroup>

          <AccountGroup label="Session">
            <button
              type="button"
              onClick={async () => {
                await authClient.signOut();
                router.replace("/");
                router.refresh();
              }}
              className="flex h-11 items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--color-line)_70%,transparent)] bg-[color-mix(in_oklab,var(--color-surface)_85%,transparent)] px-4 text-[13px] font-semibold"
            >
              <LogOut size={16} aria-hidden /> Log out
            </button>
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                setDeleteOpen(true);
              }}
              className="text-danger border-danger/25 flex h-11 items-center gap-3 rounded-2xl border px-4 text-[13px] font-semibold"
            >
              <Trash2 size={16} aria-hidden /> Delete my account
            </button>
          </AccountGroup>

          <p className="text-disabled px-1 text-[10px] leading-relaxed">
            clgwalamatch · 18+ campus dating. Your college email is never shown to anyone.
            Deleting your account removes your photos, likes and matches.
          </p>
        </div>
      </Sheet>

      <Sheet
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="Delete your account?"
      >
        <div className="flex flex-col gap-4">
          <p className="text-muted text-sm">
            Your profile, photos, likes and matches disappear right away. This cannot be
            undone.
          </p>
          <button
            type="button"
            onClick={() => void confirmDelete()}
            disabled={deleting}
            className="bg-danger flex h-12 items-center justify-center rounded-full text-[15px] font-bold text-white disabled:opacity-60"
          >
            {deleting ? "Deleting…" : "Yes, delete everything"}
          </button>
          <button
            type="button"
            onClick={() => setDeleteOpen(false)}
            className="text-muted h-10 text-sm font-semibold"
          >
            Keep my account
          </button>
        </div>
      </Sheet>
    </div>
  );
}

function Chip({
  icon,
  label,
  value,
  onClick,
  saved,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  onClick: () => void;
  saved: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="raise raise-press flex h-[58px] shrink-0 flex-col items-start justify-center gap-1 rounded-full px-4 text-left"
    >
      <span className="text-muted flex items-center gap-1.5 text-[9.5px] font-extrabold tracking-[0.12em] uppercase">
        <span className="text-accent-soft">{icon}</span>
        {label}
      </span>
      <span
        className={
          value
            ? "text-[14.5px] leading-none font-semibold text-[var(--color-ink)]"
            : "text-muted text-[13px] leading-none font-semibold"
        }
      >
        {saved ? "Saved ✓" : value || "Add"}
      </span>
    </button>
  );
}

function AccordionHeader({
  title,
  count,
  open,
  onToggle,
}: {
  title: string;
  count: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className="tap flex w-full items-center justify-between px-4 py-3.5"
    >
      <span className="flex items-baseline gap-2">
        <span className="text-[11px] font-bold tracking-[0.14em] text-[var(--color-ink)]/75 uppercase">
          {title}
        </span>
        <span className="text-muted text-[10.5px] font-bold">({count})</span>
      </span>
      <motion.span
        animate={{ rotate: open ? 180 : 0 }}
        transition={{ type: "spring", stiffness: 460, damping: 30 }}
        className="text-muted"
      >
        <ChevronDown size={16} aria-hidden />
      </motion.span>
    </button>
  );
}

function BasicRow({
  label,
  value,
  onClick,
}: {
  label: string;
  value: string | null;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="tap flex h-12 w-full items-center justify-between px-4 text-left"
    >
      <span className="text-muted text-[12px] font-semibold">{label}</span>
      <span className="flex items-center gap-1.5">
        <span
          className={value ? "text-[12.5px] font-semibold" : "text-disabled text-[12px]"}
        >
          {value || "not set"}
        </span>
        <ChevronRight size={14} className="text-disabled" aria-hidden />
      </span>
    </button>
  );
}

function Segmented({
  options,
  value,
  onPick,
  columns = 1,
}: {
  options: { value: string; label: string }[];
  value: string;
  onPick: (value: string) => void;
  columns?: number;
}) {
  return (
    <div
      className="grid gap-2 pb-2"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onPick(option.value)}
            className={[
              "tap flex h-12 items-center justify-between rounded-2xl border px-4 text-[13px] font-semibold",
              active
                ? "border-accent/40 bg-accent/14 text-ink"
                : "text-muted border-[var(--color-line)] bg-[color-mix(in_oklab,var(--color-surface)_85%,transparent)]",
            ].join(" ")}
          >
            {option.label}
            {active ? <Check size={14} className="text-accent" aria-hidden /> : null}
          </button>
        );
      })}
    </div>
  );
}

function Tile({
  icon,
  label,
  active,
  onClick,
}: {
  icon: string;
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={[
        "tap flex h-[58px] w-[64px] flex-col items-center justify-center gap-0.5 rounded-xl border",
        active
          ? "border-accent/45 bg-accent/14"
          : "border-[var(--color-line)] bg-[color-mix(in_oklab,var(--color-raised)_45%,transparent)]",
      ].join(" ")}
    >
      <span className="text-[17px] leading-none" aria-hidden>
        {icon}
      </span>
      <span className="max-w-full truncate px-1 text-[8.5px] font-semibold">{label}</span>
    </button>
  );
}

function PromptSheet({
  initial,
  index,
  onCancel,
  onSave,
}: {
  initial: ProfilePromptValue[];
  index: number | null;
  onCancel: () => void;
  onSave: (next: ProfilePromptValue[]) => void;
}) {
  const editing = index !== null ? initial[index] : null;
  const [question, setQuestion] = useState(
    editing?.question ??
      PROMPT_QUESTIONS.find((item) => !initial.some((row) => row.question === item)) ??
      PROMPT_QUESTIONS[0],
  );
  const [answer, setAnswer] = useState(editing?.answer ?? "");

  const error = promptAnswerError(answer);
  const valid = error === null;

  function submit() {
    if (!valid) return;
    const next = [...initial];
    if (index !== null) {
      next[index] = { question, answer: answer.trim() };
    } else {
      next.push({ question, answer: answer.trim() });
    }
    onSave(next.slice(0, 3));
  }

  return (
    <div className="flex flex-col gap-3 pb-2">
      <SelectField
        value={question}
        options={PROMPT_QUESTIONS.map((item) => ({ value: item, label: item }))}
        onChange={setQuestion}
      />
      <textarea
        autoFocus
        value={answer}
        onChange={(event) => setAnswer(event.target.value.slice(0, 160))}
        rows={3}
        placeholder="Keep it specific…"
        className={textareaClass}
      />
      <div className="flex items-center justify-between">
        <span className="text-danger text-[10.5px]">{error}</span>
        <span className="text-disabled text-[10px]">{answer.length}/160</span>
      </div>

      {initial.length > 1 && index !== null ? (
        <button
          type="button"
          onClick={() => onSave(initial.filter((_, itemIndex) => itemIndex !== index))}
          className="text-danger h-9 text-[11.5px] font-semibold"
        >
          Remove this prompt
        </button>
      ) : null}

      <div className="flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="h-11 flex-1 rounded-full border border-[var(--color-line)] text-[13px] font-semibold"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!valid}
          onClick={submit}
          className="accent-gradient text-canvas h-11 flex-1 rounded-full text-[13px] font-bold disabled:opacity-40"
        >
          Save prompt
        </button>
      </div>
    </div>
  );
}

function AccountGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-muted px-1 text-[10px] font-bold tracking-[0.14em] uppercase">
        {label}
      </p>
      {children}
    </div>
  );
}

function AccountRow({
  icon,
  label,
  detail,
  href,
  onClick,
  onNavigate,
}: {
  icon: React.ReactNode;
  label: string;
  detail?: string;
  href?: string;
  onClick?: () => void;
  onNavigate?: () => void;
}) {
  const inner = (
    <>
      <span className="text-accent grid size-8 shrink-0 place-items-center rounded-full bg-[color-mix(in_oklab,var(--color-raised)_55%,transparent)]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold">{label}</span>
        {detail ? (
          <span className="text-disabled block truncate text-[10.5px]">{detail}</span>
        ) : null}
      </span>
      <ArrowUpRight size={14} className="text-disabled shrink-0" aria-hidden />
    </>
  );

  const className =
    "tap flex h-11 w-full items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--color-line)_70%,transparent)] bg-[color-mix(in_oklab,var(--color-surface)_85%,transparent)] px-3 text-left";

  if (href) {
    return (
      <Link href={href} onClick={onNavigate} className={className}>
        {inner}
      </Link>
    );
  }
  return (
    <button type="button" onClick={onClick} className={className}>
      {inner}
    </button>
  );
}

function PulseCard({ pulse }: { pulse: ProfilePulse }) {
  const activeDays = pulse.week.filter((day) => day.active).length;
  const reply =
    pulse.medianReplyMinutes === null
      ? "—"
      : pulse.medianReplyMinutes < 1
        ? "<1m"
        : pulse.medianReplyMinutes < 60
          ? `${pulse.medianReplyMinutes}m`
          : `${Math.round(pulse.medianReplyMinutes / 60)}h`;
  const caption =
    pulse.totalMatches === 0
      ? "Match with someone and this starts filling in."
      : pulse.sent === 0
        ? "You have matches waiting on a first message."
        : activeDays >= 5
          ? "You've been around most days this week."
          : `${activeDays} of the last 7 days you were in a chat.`;
  const todayIndex = pulse.week.length - 1;

  const stats: { label: string; value?: string; count?: number }[] = [
    { label: "New matches", count: pulse.newMatches },
    { label: "Messages sent", count: pulse.sent },
    { label: "Typical reply", value: reply },
  ];

  return (
    <section
      className="raise rise p-4"
      style={{ "--rise-delay": "60ms" } as React.CSSProperties}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[10.5px] font-extrabold tracking-[0.18em] uppercase">
          Your pulse
        </h3>
        <Link
          href="/chat"
          className="tap text-accent-soft flex shrink-0 items-center gap-0.5 text-[10.5px] font-bold"
        >
          Chats <ChevronRight size={12} aria-hidden />
        </Link>
      </div>

      <dl className="mt-3.5 grid grid-cols-3">
        {stats.map((stat, index) => (
          <div
            key={stat.label}
            className={[
              "flex flex-col items-center gap-1.5 px-1 text-center",
              index > 0
                ? "border-l border-[color-mix(in_oklab,var(--color-line)_70%,transparent)]"
                : "",
            ].join(" ")}
          >
            <dd className="text-[30px] leading-none font-extrabold text-[var(--color-ink)] tabular-nums">
              {stat.count !== undefined ? <CountUp value={stat.count} /> : stat.value}
            </dd>
            <dt className="text-muted text-[9px] leading-tight font-bold tracking-[0.1em] uppercase">
              {stat.label}
            </dt>
          </div>
        ))}
      </dl>

      <div className="mt-4 border-t border-[color-mix(in_oklab,var(--color-line)_60%,transparent)] pt-3">
        <p className="text-muted text-[9.5px] font-extrabold tracking-[0.16em] uppercase">
          Activity week
        </p>
        <div className="mt-2.5 flex items-end justify-between px-0.5">
          {pulse.week.map((day, index) => {
            const isToday = index === todayIndex;
            return (
              <div key={index} className="flex w-6 flex-col items-center gap-1.5">
                <span
                  aria-hidden
                  className={[
                    "rounded-full",
                    isToday && day.active
                      ? "pulse-today bg-accent size-3"
                      : isToday
                        ? "size-3 bg-[color-mix(in_oklab,var(--color-accent)_30%,transparent)] ring-1 ring-[color-mix(in_oklab,var(--color-accent)_60%,transparent)]"
                        : day.active
                          ? "size-2.5 bg-[color-mix(in_oklab,var(--color-accent)_45%,transparent)]"
                          : "bg-track size-2.5",
                  ].join(" ")}
                />
                <span
                  className={[
                    "text-[9.5px] font-semibold",
                    isToday
                      ? "text-accent-soft"
                      : day.active
                        ? "text-[color-mix(in_oklab,var(--color-ink)_80%,transparent)]"
                        : "text-disabled",
                  ].join(" ")}
                >
                  {day.day}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      <p className="text-muted mt-3 text-[11px] leading-snug">{caption}</p>
    </section>
  );
}

/**
 * A number that counts up once. The final value is what the server renders, so
 * reduced motion (and no JavaScript at all) shows the real figure immediately.
 */
function CountUp({ value, duration = 520 }: { value: number; duration?: number }) {
  // Starts at 0, not at `value`: painting the final number and then resetting
  // it to 0 is a visible flash, which is exactly what a count-up must not do.
  const [shown, setShown] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    // No count-up where nobody can see it: reduced motion, or a background
    // tab whose frames are throttled anyway.
    if (
      window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
      document.visibilityState === "hidden"
    ) {
      setShown(value);
      return;
    }
    let frame = 0;
    const start = performance.now();
    setShown(0);
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / duration);
      setShown(Math.round(value * (1 - Math.pow(1 - progress, 3))));
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, duration]);

  return <>{shown}</>;
}

const inputClass =
  "h-12 w-full rounded-2xl border border-[var(--color-line)] bg-[color-mix(in_oklab,var(--color-raised)_45%,transparent)] px-4 text-[14.5px] text-ink placeholder:text-[var(--color-disabled)] focus:border-[var(--color-accent)]/60 focus:outline-none";

const textareaClass =
  "w-full resize-none rounded-2xl border border-[var(--color-line)] bg-[color-mix(in_oklab,var(--color-raised)_45%,transparent)] px-4 py-3 text-[14.5px] leading-relaxed text-ink placeholder:text-[var(--color-disabled)] focus:border-[var(--color-accent)]/60 focus:outline-none";
