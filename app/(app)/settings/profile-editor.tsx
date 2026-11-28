"use client";

import { ChevronLeft, LogOut, ShieldCheck, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { PhotoUploader } from "@/components/app/photo-uploader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet } from "@/components/ui/sheet";
import { authClient } from "@/lib/auth/client";
import type { BlockedPerson, OwnProfile } from "@/lib/social/queries";
import { deleteAccount } from "@/server/actions/account";
import { unblockUser } from "@/server/actions/discovery";
import { updateProfile } from "@/server/actions/profile";

const INTENTS = [
  { value: "dating", label: "Dating" },
  { value: "friends", label: "Friends" },
  { value: "see-where-it-goes", label: "Open to both" },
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

  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [blockedList, setBlockedList] = useState(blocked);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setStatus(null);

    const result = await updateProfile({
      bio,
      year: year ? Number(year) : null,
      branch: branch || undefined,
      heightCm: height ? Number(height) : null,
      lookingFor: intent,
      ageMin,
      ageMax,
    });

    setSaving(false);
    setStatus(
      result.ok
        ? { kind: "ok", text: "Saved. Your deck updates next time you open Discover." }
        : { kind: "error", text: result.message },
    );
    if (result.ok) router.refresh();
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

  return (
    <div className="pt-safe flex flex-col gap-6 px-4 pb-6">
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold">{profile.name}</h1>
          <p className="text-muted text-sm">
            {profile.age ? `${profile.age} · ` : ""}
            {profile.collegeName ?? "No college"}
            {profile.collegeCity ? ` · ${profile.collegeCity}` : ""}
          </p>
        </div>
        <span className="text-success flex items-center gap-1 text-xs">
          <ShieldCheck size={14} aria-hidden /> 18+
        </span>
      </header>

      <section className="flex flex-col gap-3">
        <h2 className="text-muted text-sm font-semibold">Your photos</h2>
        <PhotoUploader
          initial={profile.photos.map((photo) => ({ id: photo.id, url: photo.url }))}
        />
      </section>

      <form onSubmit={save} className="flex flex-col gap-4">
        <section className="flex flex-col gap-3">
          <h2 className="text-muted text-sm font-semibold">About you</h2>
          <label className="flex flex-col gap-1.5">
            <span className="text-muted text-sm font-medium">Bio</span>
            <textarea
              value={bio}
              onChange={(event) => setBio(event.target.value.slice(0, 240))}
              rows={3}
              placeholder="One line that isn't just your branch and year."
              className="bg-surface border-line focus:border-accent rounded-xl border px-4 py-3 text-base focus:outline-none"
            />
            <span className="text-disabled text-right text-xs">{bio.length}/240</span>
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-muted text-sm font-medium">Year</span>
              <select
                value={year}
                onChange={(event) => setYear(event.target.value)}
                className="bg-surface border-line focus:border-accent h-12 rounded-xl border px-3"
              >
                <option value="">—</option>
                {[1, 2, 3, 4, 5, 6].map((value) => (
                  <option key={value} value={value}>
                    Year {value}
                  </option>
                ))}
              </select>
            </label>
            <Input
              label="Branch"
              value={branch}
              onChange={(event) => setBranch(event.target.value.slice(0, 60))}
              placeholder="CSE"
            />
          </div>

          <Input
            label="Height (cm, optional)"
            type="number"
            inputMode="numeric"
            value={height}
            onChange={(event) => setHeight(event.target.value)}
            placeholder="170"
          />
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-muted text-sm font-semibold">What you&apos;re here for</h2>
          <div className="bg-surface border-line grid grid-cols-3 gap-1 rounded-full border p-1">
            {INTENTS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setIntent(option.value)}
                aria-pressed={intent === option.value}
                className={[
                  "h-10 rounded-full text-xs font-semibold transition-colors",
                  intent === option.value ? "bg-accent text-canvas" : "text-muted",
                ].join(" ")}
              >
                {option.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Input
              label="Youngest age"
              type="number"
              inputMode="numeric"
              value={ageMin}
              onChange={(event) => setAgeMin(Number(event.target.value))}
            />
            <Input
              label="Oldest age"
              type="number"
              inputMode="numeric"
              value={ageMax}
              onChange={(event) => setAgeMax(Number(event.target.value))}
            />
          </div>
        </section>

        {status ? (
          <p
            role="status"
            className={[
              "rounded-xl px-4 py-3 text-sm",
              status.kind === "ok"
                ? "bg-success/10 text-success"
                : "bg-danger/10 text-danger",
            ].join(" ")}
          >
            {status.text}
          </p>
        ) : null}

        <Button type="submit" fullWidth loading={saving}>
          Save changes
        </Button>
      </form>

      <section className="flex flex-col gap-2">
        <h2 className="text-muted text-sm font-semibold">Blocked</h2>
        {blockedList.length === 0 ? (
          <p className="text-disabled text-sm">Nobody blocked. Good.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {blockedList.map((person) => (
              <li
                key={person.userId}
                className="border-line flex items-center justify-between rounded-xl border px-3 py-2 text-sm"
              >
                <span className="truncate">{person.name}</span>
                <button
                  type="button"
                  onClick={() => void unblock(person.userId)}
                  className="text-muted shrink-0 text-xs underline underline-offset-2"
                >
                  Unblock
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-muted text-sm font-semibold">Rules &amp; privacy</h2>
        <Link
          href="/legal/guidelines"
          className="border-line flex h-11 items-center justify-between rounded-xl border px-4 text-sm"
        >
          Community guidelines{" "}
          <ChevronLeft className="rotate-180" size={16} aria-hidden />
        </Link>
        <Link
          href="/legal/privacy"
          className="border-line flex h-11 items-center justify-between rounded-xl border px-4 text-sm"
        >
          Privacy &amp; your data{" "}
          <ChevronLeft className="rotate-180" size={16} aria-hidden />
        </Link>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-muted text-sm font-semibold">Account</h2>
        <Button
          variant="ghost"
          fullWidth
          onClick={async () => {
            await authClient.signOut();
            router.replace("/");
            router.refresh();
          }}
        >
          <LogOut size={18} aria-hidden /> Log out
        </Button>
        <Button variant="danger" fullWidth onClick={() => setDeleteOpen(true)}>
          <Trash2 size={18} aria-hidden /> Delete my account
        </Button>
        <p className="text-disabled text-xs">
          {profile.email} · Deleting hides you from discovery immediately and erases your
          photos. Log back in within 30 days to undo? No — deletion is permanent.
        </p>
      </section>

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
          <Button variant="danger" fullWidth loading={deleting} onClick={confirmDelete}>
            Yes, delete everything
          </Button>
          <Button variant="ghost" fullWidth onClick={() => setDeleteOpen(false)}>
            Keep my account
          </Button>
        </div>
      </Sheet>
    </div>
  );
}
