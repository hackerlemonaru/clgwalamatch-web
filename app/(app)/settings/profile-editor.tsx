"use client";

import { motion } from "framer-motion";
import {
  ChevronRight,
  Cigarette,
  Dumbbell,
  GraduationCap,
  HelpCircle,
  LogOut,
  MapPin,
  Martini,
  MoreHorizontal,
  PawPrint,
  Pencil,
  Plus,
  Ruler,
  Shield,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wine,
  X,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { BannerPicker } from "@/components/app/banner-picker";
import { PhotoUploader } from "@/components/app/photo-uploader";
import { RangeSlider } from "@/components/ui/range-slider";
import { SelectField } from "@/components/ui/select-field";
import { Sheet } from "@/components/ui/sheet";
import { authClient } from "@/lib/auth/client";
import { PROMPT_QUESTIONS, type ProfilePromptValue } from "@/lib/profile/prompts";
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

/** The shortlist campus profiles actually use; free text is allowed too. */
const INTEREST_IDEAS = [
  "Football",
  "Cricket",
  "Gym",
  "Coffee",
  "Anime",
  "Music",
  "Photography",
  "Startups",
  "Coding",
  "Debate",
  "Books",
  "Travel",
  "Gaming",
  "Dance",
  "Art",
  "Volunteering",
] as const;

const LIFESTYLE: {
  key: string;
  label: string;
  options: string[];
  icon: typeof Wine;
  /** "r, g, b" so each row can tint its own selection without new tokens. */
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
  const [height, setHeight] = useState(profile.heightCm ? String(profile.heightCm) : "");
  const [intent, setIntent] = useState<Intent>(profile.lookingFor as Intent);
  const [ageMin, setAgeMin] = useState(profile.ageMin);
  const [ageMax, setAgeMax] = useState(profile.ageMax);

  const [prompts, setPrompts] = useState<ProfilePromptValue[]>(profile.prompts);
  const [hometown, setHometown] = useState(profile.hometown ?? "");
  const [interests, setInterests] = useState<string[]>(profile.interests);
  const [lifestyle, setLifestyle] = useState<Record<string, string>>(profile.lifestyle);
  const [interestsOpen, setInterestsOpen] = useState(false);
  const [newInterest, setNewInterest] = useState("");

  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );
  const [moreOpen, setMoreOpen] = useState(false);
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [blockedList, setBlockedList] = useState(blocked);

  const dirty =
    bio !== (profile.bio ?? "") ||
    year !== (profile.year ? String(profile.year) : "") ||
    branch !== (profile.branch ?? "") ||
    height !== (profile.heightCm ? String(profile.heightCm) : "") ||
    intent !== (profile.lookingFor as Intent) ||
    ageMin !== profile.ageMin ||
    ageMax !== profile.ageMax ||
    hometown !== (profile.hometown ?? "") ||
    interests.join("|") !== profile.interests.join("|") ||
    JSON.stringify(lifestyle) !== JSON.stringify(profile.lifestyle);

  const completeness = useMemo(() => {
    const checks = [
      profile.photos.length > 0,
      Boolean(profile.bio),
      profile.prompts.length >= 3,
      Boolean(profile.year),
      Boolean(profile.branch),
      Boolean(profile.collegeName),
    ];
    return Math.round((checks.filter(Boolean).length / checks.length) * 100);
  }, [profile]);

  async function save() {
    setSaving(true);
    setStatus(null);

    const result = await updateProfile({
      bio,
      year: year ? Number(year) : null,
      branch: branch || undefined,
      heightCm: height ? Number(height) : null,
      lookingFor: intent,
      ageMin,
      ageMax: Math.max(ageMax, ageMin),
      hometown: hometown || null,
      interests,
      lifestyle,
    });

    setSaving(false);
    if (!result.ok) {
      setStatus({ kind: "error", text: result.message });
      return;
    }
    setStatus({ kind: "ok", text: "Saved. Your deck uses this from the next card." });
    router.refresh();
  }

  async function savePrompts(next: ProfilePromptValue[]) {
    const result = await updateProfile({ prompts: next });
    if (!result.ok) {
      setStatus({ kind: "error", text: result.message });
      return;
    }
    setPrompts(next);
    setPromptsOpen(false);
    router.refresh();
  }

  async function unblock(userId: string) {
    setBlockedList((current) => current.filter((person) => person.userId !== userId));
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

  const cover = profile.photos[0]?.url ?? null;
  const maxAge = Math.max(45, ageMax);
  const yearOptions = [
    { value: "", label: "Not saying" },
    ...[1, 2, 3, 4, 5, 6].map((value) => ({
      value: String(value),
      label: `Year ${value}`,
    })),
  ];
  const nextStep = !profile.photos.length
    ? "One clear photo does more than any other field here."
    : profile.prompts.length < 3
      ? `Add ${3 - profile.prompts.length} more prompt${3 - profile.prompts.length === 1 ? "" : "s"} — they are what people reply to.`
      : !profile.bio
        ? "Write one line that isn't your branch and year."
        : !profile.hometown
          ? "Add your hometown: it gives people an easy first message."
          : "Add a few interests and you're done.";

  return (
    <div className="relative flex flex-col gap-3.5 px-3 pb-[calc(var(--tabbar-height)+var(--safe-bottom)+5.5rem)]">
      {/* Full-bleed cover with the identity block overlapping it, the way a
          profile header reads on Hinge or Instagram. No bar sitting on top. */}
      <section className="relative -mx-3 overflow-hidden">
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

        <div
          className="absolute inset-x-0 top-0 z-10 flex items-center justify-between px-4"
          style={{ paddingTop: "calc(0.4rem + var(--safe-top))" }}
        >
          <span className="rounded-full border border-white/20 bg-black/35 px-3 py-1 text-[9.5px] font-extrabold tracking-[0.16em] text-white/85 uppercase backdrop-blur-md">
            Your profile
          </span>
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            aria-label="More options"
            className="tap grid size-9 place-items-center rounded-full border border-white/20 bg-black/35 text-white/90 backdrop-blur-md"
          >
            <MoreHorizontal size={17} aria-hidden />
          </button>
        </div>

        <div className="relative -mt-16 px-4">
          <div className="flex items-end gap-3">
            <span className="relative size-[92px] shrink-0 overflow-hidden rounded-[30px] bg-[var(--color-raised)] ring-[3px] ring-[var(--color-canvas)]">
              {cover ? (
                <Image
                  src={cover}
                  alt={profile.name}
                  fill
                  sizes="92px"
                  className="object-cover"
                />
              ) : null}
            </span>
            <div className="mb-1.5 min-w-0 flex-1">
              <h2 className="truncate text-[23px] leading-tight">{profile.name}</h2>
              <p className="text-muted truncate text-[12px]">
                {profile.age ? `${profile.age} · ` : ""}
                {profile.collegeName ?? "Add your college"}
              </p>
            </div>
            <span className="bg-success/14 text-success mb-2 flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[10px] font-bold">
              <ShieldCheck size={11} aria-hidden /> 18+
            </span>
          </div>

          <div className="mt-3 flex flex-wrap gap-1.5">
            {profile.branch ? <Pill>{profile.branch}</Pill> : null}
            {profile.year ? <Pill>Year {profile.year}</Pill> : null}
            {profile.heightCm ? (
              <Pill>
                <Ruler size={10} aria-hidden /> {profile.heightCm} cm
              </Pill>
            ) : null}
            {profile.collegeCity ? <Pill>{profile.collegeCity}</Pill> : null}
          </div>
        </div>
      </section>

      <section className="card flex flex-col gap-2.5 p-4">
        <div className="flex items-baseline justify-between">
          <p className="text-muted text-[10.5px] font-bold tracking-[0.16em] uppercase">
            Profile strength
          </p>
          <p className="text-[13px] font-extrabold tabular-nums">{completeness}%</p>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-white/8">
          <motion.div
            initial={{ width: 0 }}
            animate={{ width: `${completeness}%` }}
            transition={{ type: "spring", stiffness: 160, damping: 26 }}
            className="accent-gradient h-full rounded-full shadow-[0_0_16px_-2px_rgba(255,77,109,0.8)]"
          />
        </div>
        <p className="text-disabled text-[11px] leading-snug">{nextStep}</p>
      </section>

      {/* Matches already have a home in Chat, so the profile shows the shape of
          the week instead of a second grid of faces. */}
      <PulseCard pulse={pulse} />

      <Card title="Your photos" icon={<Pencil size={12} aria-hidden />}>
        <PhotoUploader
          initial={profile.photos.map((photo) => ({ id: photo.id, url: photo.url }))}
          max={5}
          hint="Tap ★ to make a photo your profile picture."
        />
      </Card>

      <Card
        title="Prompts"
        aside={prompts.length < 3 ? `${3 - prompts.length} left` : "3/3"}
        icon={<Pencil size={12} aria-hidden />}
        onEdit={() => setPromptsOpen(true)}
      >
        {prompts.length === 0 ? (
          <button
            type="button"
            onClick={() => setPromptsOpen(true)}
            className="tap flex items-center justify-between rounded-2xl border border-dashed border-white/12 px-4 py-3 text-left text-[12px] font-semibold text-[var(--color-muted)]"
          >
            Add three prompts — the easiest way to get a real first message.
            <ChevronRight size={15} aria-hidden />
          </button>
        ) : (
          <ul className="flex flex-col gap-2">
            {prompts.map((prompt) => (
              <li key={prompt.question} className="rounded-2xl bg-white/4 p-3">
                <p className="text-muted text-[10px] font-bold tracking-[0.1em] uppercase">
                  {prompt.question}
                </p>
                <p className="mt-0.5 text-[13px] font-medium">{prompt.answer}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="About you" icon={<GraduationCap size={12} aria-hidden />}>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-muted text-[11px] font-semibold">Bio</span>
            <textarea
              value={bio}
              onChange={(event) => setBio(event.target.value.slice(0, 240))}
              rows={3}
              placeholder="One line that isn't just your branch and year."
              className={textareaClass}
            />
            <span className="text-disabled text-right text-[10px]">{bio.length}/240</span>
          </label>

          {/* Full-width rows: the old two-column grid squeezed Year and Branch
              into two small boxes with an OS-coloured dropdown. */}
          <div className="flex flex-col gap-1.5">
            <span className="text-muted text-[11px] font-semibold">Year</span>
            <SelectField
              value={year}
              options={yearOptions}
              onChange={setYear}
              columns={3}
              placeholder="Pick your year"
            />
          </div>

          <label className="flex flex-col gap-1.5">
            <span className="text-muted text-[11px] font-semibold">Branch</span>
            <input
              value={branch}
              onChange={(event) => setBranch(event.target.value.slice(0, 60))}
              placeholder="CSE"
              className={inputClass}
            />
          </label>

          <label className="flex flex-col gap-1.5">
            <span className="text-muted text-[11px] font-semibold">
              Height <span className="font-normal">(optional)</span>
            </span>
            <span className="relative">
              <input
                value={height}
                onChange={(event) => setHeight(event.target.value.replace(/\D/g, ""))}
                inputMode="numeric"
                placeholder="170"
                className={`${inputClass} pr-12`}
              />
              <span className="text-disabled pointer-events-none absolute inset-y-0 right-4 grid place-items-center text-[12px] font-bold">
                cm
              </span>
            </span>
          </label>

          <label className="flex flex-col gap-1.5">
            <span className="text-muted flex items-center gap-1 text-[11px] font-semibold">
              <MapPin size={10} aria-hidden /> Hometown{" "}
              <span className="font-normal">(optional)</span>
            </span>
            <input
              value={hometown}
              onChange={(event) => setHometown(event.target.value.slice(0, 40))}
              placeholder="Where you're from"
              className={inputClass}
            />
          </label>
        </div>
      </Card>

      <Card
        title="Interests"
        aside={`${interests.length}/8`}
        icon={<Sparkles size={12} aria-hidden />}
        onEdit={() => setInterestsOpen(true)}
      >
        {interests.length === 0 ? (
          <button
            type="button"
            onClick={() => setInterestsOpen(true)}
            className="tap flex items-center justify-between rounded-2xl border border-dashed border-white/12 px-4 py-3 text-left text-[12px] font-semibold text-[var(--color-muted)]"
          >
            Add a few things you actually do on campus.
            <Plus size={14} aria-hidden />
          </button>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {interests.map((interest) => (
              <li key={interest}>
                <span className="border-accent/25 bg-accent/10 flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-semibold text-[var(--color-ink)]">
                  {interest}
                  <button
                    type="button"
                    onClick={() =>
                      setInterests((current) =>
                        current.filter((item) => item !== interest),
                      )
                    }
                    aria-label={`Remove ${interest}`}
                    className="text-muted"
                  >
                    <X size={10} aria-hidden />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Lifestyle" icon={<Martini size={12} aria-hidden />}>
        <div className="flex flex-col gap-2.5">
          {LIFESTYLE.map((row) => {
            const Icon = row.icon;
            const selected = lifestyle[row.key] ?? "";
            return (
              <div
                key={row.key}
                className="rounded-[18px] border border-white/[0.06] bg-gradient-to-b from-white/[0.04] to-white/[0.012] p-2.5"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden
                      className="grid size-[26px] shrink-0 place-items-center rounded-full border"
                      style={{
                        backgroundColor: `rgba(${row.hue}, 0.12)`,
                        borderColor: `rgba(${row.hue}, 0.22)`,
                        color: `rgb(${row.hue})`,
                      }}
                    >
                      <Icon size={12} />
                    </span>
                    <span className="truncate text-[12px] font-semibold">
                      {row.label}
                    </span>
                  </span>
                  <span
                    className={[
                      "shrink-0 text-[10.5px] font-semibold",
                      selected ? "text-white/65" : "text-[var(--color-disabled)]",
                    ].join(" ")}
                  >
                    {selected || "Not set"}
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.06] bg-black/25 p-1">
                  {row.options.map((option) => {
                    const active = selected === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        onClick={() =>
                          setLifestyle((current) => ({
                            ...current,
                            [row.key]: active ? "" : option,
                          }))
                        }
                        aria-pressed={active}
                        className={[
                          "tap relative h-10 touch-manipulation overflow-hidden rounded-[9px] text-[11.5px] font-semibold select-none",
                          active ? "text-ink" : "text-muted",
                        ].join(" ")}
                      >
                        {active ? (
                          <motion.span
                            layoutId={`lifestyle-${row.key}`}
                            transition={{ type: "spring", stiffness: 520, damping: 38 }}
                            className="absolute inset-0 rounded-[9px] border"
                            style={{
                              backgroundImage: `linear-gradient(140deg, rgba(${row.hue}, 0.30), rgba(${row.hue}, 0.08))`,
                              borderColor: `rgba(${row.hue}, 0.34)`,
                              boxShadow: `inset 0 1px 0 rgba(255,255,255,0.12), 0 6px 16px -12px rgba(${row.hue}, 0.9)`,
                            }}
                          />
                        ) : null}
                        <span className="relative z-10 flex items-center justify-center gap-1.5">
                          {active ? (
                            <span
                              aria-hidden
                              className="size-1 rounded-full"
                              style={{ backgroundColor: `rgb(${row.hue})` }}
                            />
                          ) : null}
                          {option}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <p className="px-0.5 text-[10.5px] leading-snug text-[var(--color-disabled)]">
            Small signals only — they tune who you see, never a score.
          </p>
        </div>
      </Card>

      <Card title="Who you see" icon={<SlidersHorizontal size={12} aria-hidden />}>
        <div className="flex flex-col gap-3">
          <RangeSlider
            min={18}
            max={maxAge}
            value={[ageMin, ageMax]}
            onChange={([nextMin, nextMax]) => {
              setAgeMin(nextMin);
              setAgeMax(nextMax);
            }}
            label="Age range"
            ticks={[21, 25, 30, 35, 40]}
          />

          <div className="grid grid-cols-3 gap-1 rounded-full border border-white/8 bg-white/4 p-1">
            {INTENTS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setIntent(option.value)}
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
        </div>
      </Card>

      <Card id="blocked" title="Blocked" aside={`${blockedList.length}`}>
        {blockedList.length === 0 ? (
          <p className="text-disabled text-[12px]">Nobody blocked. Good.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {blockedList.map((person) => (
              <li
                key={person.userId}
                className="flex items-center justify-between rounded-xl border border-white/8 px-3 py-2 text-[13px]"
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
      </Card>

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

      {/* Save bar: only exists while something is actually unsaved. */}
      {dirty ? (
        <div
          className="fixed inset-x-0 z-30 mx-auto w-full max-w-[430px] px-4"
          style={{ bottom: "calc(var(--tabbar-height) + var(--safe-bottom) + 0.6rem)" }}
        >
          <div className="glass flex items-center gap-3 rounded-full p-1.5 pl-4">
            <span className="text-muted flex-1 text-[11px] font-semibold">
              Unsaved changes
            </span>
            <button
              type="button"
              onClick={() => {
                setBio(profile.bio ?? "");
                setYear(profile.year ? String(profile.year) : "");
                setBranch(profile.branch ?? "");
                setHeight(profile.heightCm ? String(profile.heightCm) : "");
                setIntent(profile.lookingFor as Intent);
                setAgeMin(profile.ageMin);
                setAgeMax(profile.ageMax);
                setHometown(profile.hometown ?? "");
                setInterests(profile.interests);
                setLifestyle(profile.lifestyle);
                setStatus(null);
              }}
              aria-label="Discard changes"
              className="text-muted grid size-9 place-items-center rounded-full"
            >
              <X size={16} aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => void save()}
              disabled={saving}
              className="accent-gradient text-canvas tap h-11 flex-1 rounded-full text-[14px] font-bold disabled:opacity-60"
            >
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      ) : null}

      <Sheet
        open={interestsOpen}
        onClose={() => setInterestsOpen(false)}
        title="Your interests"
      >
        <div className="flex flex-col gap-4 pb-2">
          <p className="text-muted text-[12px]">
            Up to eight. They show up on your card and give people an opener.
          </p>
          <div className="flex flex-wrap gap-1.5">
            {Array.from(new Set([...INTEREST_IDEAS, ...interests])).map((idea) => {
              const active = interests.includes(idea);
              return (
                <button
                  key={idea}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    setInterests((current) =>
                      active
                        ? current.filter((item) => item !== idea)
                        : current.length >= 8
                          ? current
                          : [...current, idea],
                    )
                  }
                  className={[
                    "tap h-9 rounded-full border px-3 text-[12px] font-semibold",
                    active
                      ? "border-accent/35 bg-accent/15 text-ink"
                      : "text-muted border-white/10 bg-white/4",
                  ].join(" ")}
                >
                  {idea}
                </button>
              );
            })}
          </div>

          <form
            onSubmit={(event) => {
              event.preventDefault();
              const value = newInterest.trim().slice(0, 24);
              if (!value) return;
              if (interests.length >= 8 || interests.includes(value)) return;
              setInterests((current) => [...current, value]);
              setNewInterest("");
            }}
            className="flex gap-2"
          >
            <input
              value={newInterest}
              onChange={(event) => setNewInterest(event.target.value.slice(0, 24))}
              placeholder="Something else…"
              className={inputClass}
            />
            <button
              type="submit"
              aria-label="Add interest"
              className="accent-gradient text-canvas grid size-11 shrink-0 place-items-center rounded-xl"
            >
              <Plus size={16} aria-hidden />
            </button>
          </form>

          <button
            type="button"
            onClick={() => setInterestsOpen(false)}
            className="accent-gradient text-canvas h-11 rounded-full text-[13px] font-bold"
          >
            Done · {interests.length}/8
          </button>
        </div>
      </Sheet>

      <Sheet
        open={promptsOpen}
        onClose={() => setPromptsOpen(false)}
        title="Your prompts"
      >
        <PromptEditor
          initial={prompts}
          onCancel={() => setPromptsOpen(false)}
          onSave={(next) => void savePrompts(next)}
        />
      </Sheet>

      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title="Account">
        <div className="flex max-h-[74vh] flex-col gap-3.5 overflow-y-auto pb-2">
          <div className="flex items-center gap-3 rounded-2xl border border-white/8 bg-white/3 p-3">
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
              detail="Hosting and joining"
              href="/events?scope=mine"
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
              className="flex h-11 items-center gap-3 rounded-2xl border border-white/8 bg-white/3 px-4 text-[13px] font-semibold"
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

function PromptEditor({
  initial,
  onCancel,
  onSave,
}: {
  initial: ProfilePromptValue[];
  onCancel: () => void;
  onSave: (next: ProfilePromptValue[]) => void;
}) {
  const [rows, setRows] = useState<{ question: string; answer: string }[]>(() => {
    const seed = [...initial];
    while (seed.length < 3) {
      seed.push({
        question: PROMPT_QUESTIONS[seed.length] ?? PROMPT_QUESTIONS[0],
        answer: "",
      });
    }
    return seed.slice(0, 3);
  });

  const valid = rows.every((row) => row.answer.trim().length > 0);

  return (
    <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto pb-2">
      <p className="text-muted text-[12px]">
        Three answers, 160 characters each. This is what people reply to.
      </p>
      {rows.map((row, index) => (
        <div key={index} className="flex flex-col gap-2 rounded-2xl bg-white/4 p-3">
          <SelectField
            value={row.question}
            options={PROMPT_QUESTIONS.map((question) => ({
              value: question,
              label: question,
            }))}
            onChange={(question) =>
              setRows((current) =>
                current.map((item, itemIndex) =>
                  itemIndex === index ? { ...item, question } : item,
                ),
              )
            }
          />
          <input
            value={row.answer}
            onChange={(event) =>
              setRows((current) =>
                current.map((item, itemIndex) =>
                  itemIndex === index
                    ? { ...item, answer: event.target.value.slice(0, 160) }
                    : item,
                ),
              )
            }
            placeholder="Keep it specific…"
            className="border-b border-white/8 bg-transparent pb-2 text-[14px] focus:border-[var(--color-accent)]/60 focus:outline-none"
          />
        </div>
      ))}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="h-11 flex-1 rounded-full border border-white/10 text-[13px] font-semibold"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!valid}
          onClick={() => onSave(rows)}
          className="accent-gradient text-canvas h-11 flex-1 rounded-full text-[13px] font-bold disabled:opacity-40"
        >
          Save prompts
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
      <span className="text-accent grid size-8 shrink-0 place-items-center rounded-full bg-white/6">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold">{label}</span>
        {detail ? (
          <span className="text-disabled block truncate text-[10.5px]">{detail}</span>
        ) : null}
      </span>
      <ChevronRight size={15} className="text-disabled shrink-0" aria-hidden />
    </>
  );

  const className =
    "tap flex h-11 w-full items-center gap-3 rounded-2xl border border-white/8 bg-white/3 px-3 text-left";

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

  return (
    <section className="relative overflow-hidden rounded-[22px] border border-white/[0.08] bg-[var(--color-surface)] p-4">
      <span
        aria-hidden
        className="pointer-events-none absolute -top-20 -right-14 size-44 rounded-full bg-[radial-gradient(circle,rgba(255,77,109,0.26),transparent_70%)]"
      />

      <div className="relative flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10px] font-bold tracking-[0.16em] text-[var(--color-muted)] uppercase">
            Your pulse
          </p>
          <p className="mt-1 text-[13px] font-semibold">Your last seven days in chats</p>
        </div>
        <Link
          href="/chat"
          className="tap flex shrink-0 items-center gap-0.5 rounded-full border border-white/10 bg-white/[0.05] py-1 pr-1.5 pl-2.5 text-[10.5px] font-bold text-[var(--color-muted)]"
        >
          Chats
          <ChevronRight size={12} aria-hidden />
        </Link>
      </div>

      <div className="relative mt-3.5 flex items-center justify-between px-1">
        {pulse.week.map((day, index) => (
          <div key={index} className="flex w-6 flex-col items-center gap-1.5">
            <motion.span
              initial={{ scale: 0.5, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              transition={{
                delay: 0.04 + index * 0.035,
                type: "spring",
                stiffness: 400,
                damping: 24,
              }}
              className={[
                "size-2.5 rounded-full",
                day.active
                  ? "accent-gradient shadow-[0_0_10px_rgba(255,77,109,0.55)]"
                  : "bg-white/10",
              ].join(" ")}
            />
            <span
              className={[
                "text-[9px] font-semibold",
                day.active ? "text-white/70" : "text-[var(--color-disabled)]",
              ].join(" ")}
            >
              {day.day}
            </span>
          </div>
        ))}
      </div>

      <dl className="relative mt-4 grid grid-cols-3 divide-x divide-white/[0.07] rounded-2xl border border-white/[0.07] bg-black/25 py-2.5">
        {[
          { label: "New matches", value: String(pulse.newMatches) },
          { label: "Messages sent", value: String(pulse.sent) },
          { label: "Typical reply", value: reply },
        ].map((stat) => (
          <div
            key={stat.label}
            className="flex flex-col-reverse items-center gap-0.5 px-1"
          >
            <dt className="text-[9px] font-semibold tracking-[0.04em] text-[var(--color-disabled)] uppercase">
              {stat.label}
            </dt>
            <dd className="text-[16px] leading-tight font-extrabold tabular-nums">
              {stat.value}
            </dd>
          </div>
        ))}
      </dl>

      <p className="relative mt-2.5 px-0.5 text-[11px] leading-snug text-[var(--color-muted)]">
        {caption}
      </p>
    </section>
  );
}

function Card({
  id,
  title,
  aside,
  icon,
  onEdit,
  children,
}: {
  id?: string;
  title: string;
  aside?: string;
  icon?: React.ReactNode;
  onEdit?: () => void;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="card flex scroll-mt-24 flex-col gap-3.5 p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-[11px] font-bold tracking-[0.14em] text-[var(--color-ink)]/75 uppercase">
          {icon ? (
            <span className="border-accent/25 bg-accent/12 text-accent grid size-6 shrink-0 place-items-center rounded-full border">
              {icon}
            </span>
          ) : null}
          {title}
        </h3>
        {onEdit ? (
          <button
            type="button"
            onClick={onEdit}
            className="border-accent/25 bg-accent/10 text-accent tap flex h-7 items-center rounded-full border px-2.5 text-[11px] font-bold"
          >
            Edit
          </button>
        ) : aside ? (
          <span className="text-muted shrink-0 rounded-full bg-white/6 px-2 py-0.5 text-[10.5px] font-bold">
            {aside}
          </span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function Pill({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1 rounded-full border border-white/8 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-[var(--color-ink)]/85">
      {children}
    </span>
  );
}

const inputClass =
  "h-12 w-full rounded-2xl border border-white/10 bg-white/5 px-4 text-[14.5px] text-ink placeholder:text-[var(--color-disabled)] focus:border-[var(--color-accent)]/60 focus:outline-none";

const textareaClass =
  "w-full resize-none rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-[14.5px] leading-relaxed text-ink placeholder:text-[var(--color-disabled)] focus:border-[var(--color-accent)]/60 focus:outline-none";
