"use client";

import {
  BadgeCheck,
  ChevronRight,
  GraduationCap,
  LogOut,
  MoreHorizontal,
  Pencil,
  Ruler,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { PhotoUploader } from "@/components/app/photo-uploader";
import { Sheet } from "@/components/ui/sheet";
import { authClient } from "@/lib/auth/client";
import { PROMPT_QUESTIONS, type ProfilePromptValue } from "@/lib/profile/prompts";
import type { BlockedPerson, OwnProfile } from "@/lib/social/queries";
import { deleteAccount } from "@/server/actions/account";
import { unblockUser } from "@/server/actions/discovery";
import { updateProfile } from "@/server/actions/profile";

const INTENTS = [
  { value: "dating", label: "Dating" },
  { value: "friends", label: "Friends" },
  { value: "see-where-it-goes", label: "Both" },
] as const;

type Intent = (typeof INTENTS)[number]["value"];

export function ProfileEditor({
  profile,
  blocked,
}: {
  profile: OwnProfile;
  blocked: BlockedPerson[];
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
    ageMax !== profile.ageMax;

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

  return (
    <div className="relative flex flex-col gap-4 px-4 pb-[calc(var(--tabbar-height)+var(--safe-bottom)+5.5rem)]">
      <header
        className="sticky top-0 z-20 -mx-4 flex items-center justify-between px-5 pt-3 pb-2"
        style={{ paddingTop: "calc(0.5rem + var(--safe-top))" }}
      >
        <div className="glass absolute inset-0 -z-10" aria-hidden />
        <h1 className="text-base font-extrabold">Profile</h1>
        <button
          type="button"
          onClick={() => setMoreOpen(true)}
          aria-label="More options"
          className="tap grid size-9 place-items-center rounded-full border border-white/10 bg-white/6"
        >
          <MoreHorizontal size={18} aria-hidden />
        </button>
      </header>

      {/* Hero: cover photo, avatar, identity, completeness. */}
      <section className="relative overflow-hidden rounded-[26px] border border-white/8">
        <div className="relative h-36">
          {cover ? (
            <Image
              src={cover}
              alt=""
              fill
              sizes="430px"
              className="scale-105 object-cover opacity-70 blur-[1px]"
            />
          ) : (
            <div className="accent-gradient absolute inset-0 opacity-70" />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-[var(--color-surface)] via-[var(--color-surface)]/40 to-transparent" />
        </div>

        <div className="relative -mt-12 flex flex-col gap-3 px-4 pb-4">
          <div className="flex items-end gap-3">
            <span className="relative size-[86px] shrink-0 overflow-hidden rounded-[26px] bg-[var(--color-raised)] ring-[3px] ring-[var(--color-surface)]">
              {cover ? (
                <Image
                  src={cover}
                  alt={profile.name}
                  fill
                  sizes="86px"
                  className="object-cover"
                />
              ) : null}
            </span>
            <div className="mb-1 min-w-0 flex-1">
              <h2 className="truncate text-xl leading-tight">{profile.name}</h2>
              <p className="text-muted truncate text-[12px]">
                {profile.age ? `${profile.age} · ` : ""}
                {profile.collegeName ?? "Add your college"}
              </p>
            </div>
            <span className="bg-success/12 text-success mb-1 flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[10px] font-bold">
              <ShieldCheck size={11} aria-hidden /> 18+
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {profile.branch ? <Pill>{profile.branch}</Pill> : null}
            {profile.year ? <Pill>Year {profile.year}</Pill> : null}
            {profile.heightCm ? (
              <Pill>
                <Ruler size={10} aria-hidden /> {profile.heightCm} cm
              </Pill>
            ) : null}
            {profile.collegeCity ? <Pill>{profile.collegeCity}</Pill> : null}
          </div>

          <div className="mt-1 flex items-center gap-3 rounded-2xl border border-white/8 bg-white/4 p-3">
            <Ring value={completeness} />
            <div className="min-w-0 flex-1">
              <p className="text-[12px] font-bold">
                {completeness === 100 ? "Profile complete" : `${completeness}% complete`}
              </p>
              <p className="text-muted text-[11px] leading-snug">
                {completeness === 100
                  ? "Profiles like yours get the most replies."
                  : "A full profile is ranked higher in Discover and gets more likes."}
              </p>
            </div>
            {completeness < 100 ? (
              <Sparkles size={16} className="text-accent shrink-0" aria-hidden />
            ) : (
              <BadgeCheck size={18} className="text-success shrink-0" aria-hidden />
            )}
          </div>
        </div>
      </section>

      <Card
        title="Your photos"
        aside={`${profile.photos.length}/5`}
        icon={<Pencil size={12} aria-hidden />}
      >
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

          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex flex-col gap-1.5">
              <span className="text-muted text-[11px] font-semibold">Year</span>
              <select
                value={year}
                onChange={(event) => setYear(event.target.value)}
                className={inputClass}
              >
                <option value="">—</option>
                {[1, 2, 3, 4, 5, 6].map((value) => (
                  <option key={value} value={value}>
                    Year {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-muted text-[11px] font-semibold">Branch</span>
              <input
                value={branch}
                onChange={(event) => setBranch(event.target.value.slice(0, 60))}
                placeholder="CSE"
                className={inputClass}
              />
            </label>
          </div>

          <label className="flex flex-col gap-1.5">
            <span className="text-muted text-[11px] font-semibold">
              Height in cm <span className="font-normal">(optional)</span>
            </span>
            <input
              value={height}
              onChange={(event) => setHeight(event.target.value.replace(/\D/g, ""))}
              inputMode="numeric"
              placeholder="170"
              className={inputClass}
            />
          </label>
        </div>
      </Card>

      <Card title="Who you see" icon={<SlidersHorizontal size={12} aria-hidden />}>
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <span className="text-muted text-[11px] font-semibold">Age range</span>
            <span className="text-[13px] font-bold">
              {ageMin}–{ageMax}
            </span>
          </div>
          <input
            type="range"
            min={18}
            max={45}
            value={ageMin}
            onChange={(event) => {
              const next = Number(event.target.value);
              setAgeMin(next);
              if (next > ageMax) setAgeMax(next);
            }}
            aria-label="Youngest age"
            className="h-1.5 w-full accent-[var(--color-accent)]"
          />
          <input
            type="range"
            min={18}
            max={45}
            value={ageMax}
            onChange={(event) => {
              const next = Number(event.target.value);
              setAgeMax(next);
              if (next < ageMin) setAgeMin(next);
            }}
            aria-label="Oldest age"
            className="h-1.5 w-full accent-[var(--color-accent)]"
          />

          <div className="grid grid-cols-3 gap-1 rounded-full border border-white/8 bg-white/4 p-1">
            {INTENTS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setIntent(option.value)}
                aria-pressed={intent === option.value}
                className={[
                  "tap h-9 rounded-full text-[12px] font-semibold",
                  intent === option.value ? "bg-ink text-canvas" : "text-muted",
                ].join(" ")}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </Card>

      <Card title="Blocked" aside={`${blockedList.length}`}>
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
        <div className="flex flex-col gap-2 pb-2">
          <Link
            href="/events?scope=mine"
            onClick={() => setMoreOpen(false)}
            className="flex h-12 items-center justify-between rounded-2xl border border-white/8 px-4 text-[13px] font-semibold"
          >
            My events <ChevronRight size={16} className="text-muted" aria-hidden />
          </Link>
          <button
            type="button"
            onClick={async () => {
              await authClient.signOut();
              router.replace("/");
              router.refresh();
            }}
            className="flex h-12 items-center gap-2 rounded-2xl border border-white/8 px-4 text-[13px] font-semibold"
          >
            <LogOut size={16} aria-hidden /> Log out
          </button>
          <button
            type="button"
            onClick={() => {
              setMoreOpen(false);
              setDeleteOpen(true);
            }}
            className="text-danger border-danger/25 flex h-12 items-center gap-2 rounded-2xl border px-4 text-[13px] font-semibold"
          >
            <Trash2 size={16} aria-hidden /> Delete my account
          </button>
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
          <select
            value={row.question}
            onChange={(event) =>
              setRows((current) =>
                current.map((item, itemIndex) =>
                  itemIndex === index ? { ...item, question: event.target.value } : item,
                ),
              )
            }
            className="bg-transparent text-[11px] font-bold tracking-[0.08em] uppercase focus:outline-none"
          >
            {PROMPT_QUESTIONS.map((question) => (
              <option key={question} value={question} className="bg-[#14161b]">
                {question}
              </option>
            ))}
          </select>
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

function Card({
  title,
  aside,
  icon,
  onEdit,
  children,
}: {
  title: string;
  aside?: string;
  icon?: React.ReactNode;
  onEdit?: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className="card flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between">
        <h3 className="text-muted flex items-center gap-1.5 text-[11px] font-bold tracking-[0.12em] uppercase">
          {icon}
          {title}
        </h3>
        {onEdit ? (
          <button
            type="button"
            onClick={onEdit}
            className="text-accent tap text-[11px] font-bold"
          >
            Edit
          </button>
        ) : aside ? (
          <span className="text-disabled text-[11px] font-semibold">{aside}</span>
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

function Ring({ value }: { value: number }) {
  const radius = 15;
  const circumference = 2 * Math.PI * radius;
  return (
    <svg width="40" height="40" viewBox="0 0 40 40" className="shrink-0" aria-hidden>
      <circle
        cx="20"
        cy="20"
        r={radius}
        fill="none"
        stroke="rgba(255,255,255,0.1)"
        strokeWidth="4"
      />
      <circle
        cx="20"
        cy="20"
        r={radius}
        fill="none"
        stroke="url(#ringGradient)"
        strokeWidth="4"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - value / 100)}
        transform="rotate(-90 20 20)"
        style={{ transition: "stroke-dashoffset 600ms var(--ease-spring)" }}
      />
      <defs>
        <linearGradient id="ringGradient" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ff5f7e" />
          <stop offset="100%" stopColor="#ffb36b" />
        </linearGradient>
      </defs>
      <text
        x="20"
        y="23.5"
        textAnchor="middle"
        fontSize="10"
        fontWeight="800"
        fill="#f6f7f9"
      >
        {value}
      </text>
    </svg>
  );
}

const inputClass =
  "h-11 w-full rounded-xl border border-white/8 bg-white/5 px-3 text-[14px] text-ink placeholder:text-[var(--color-disabled)] focus:border-[var(--color-accent)]/60 focus:outline-none";

const textareaClass =
  "w-full resize-none rounded-xl border border-white/8 bg-white/5 px-3 py-2.5 text-[14px] text-ink placeholder:text-[var(--color-disabled)] focus:border-[var(--color-accent)]/60 focus:outline-none";
