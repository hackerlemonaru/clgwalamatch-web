"use client";

import { ArrowLeft, Loader2, MapPin, Sparkles, Video } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import {
  EVENT_KINDS,
  LOOKING_FOR,
  type EventKind,
  type LookingFor,
  eventKind,
} from "@/lib/events/meta";
import { createEvent } from "@/server/actions/events";

/** Local `YYYY-MM-DDTHH:mm` for a datetime-local input, timezone-correct. */
function localStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

export function NewEventForm({ hostName }: { hostName: string }) {
  const router = useRouter();

  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<EventKind>("hackathon");
  const [mode, setMode] = useState<"offline" | "online">("offline");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [venue, setVenue] = useState("");
  const [city, setCity] = useState("");
  const [link, setLink] = useState("");
  const [capacity, setCapacity] = useState("");
  const [lookingFor, setLookingFor] = useState<LookingFor>("anyone");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Default to tomorrow evening. Set after mount so SSR and client agree.
  useEffect(() => {
    if (startsAt) return;
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(18, 0, 0, 0);
    setStartsAt(localStamp(tomorrow));
    const end = new Date(tomorrow);
    end.setHours(21, 0, 0, 0);
    setEndsAt(localStamp(end));
  }, [startsAt]);

  const meta = useMemo(() => eventKind(kind), [kind]);
  const tagList = tags
    .split(",")
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 5);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);

    const result = await createEvent({
      title,
      description,
      kind,
      mode,
      startsAt,
      endsAt: endsAt || null,
      venue: mode === "offline" ? venue : undefined,
      city: mode === "offline" ? city : undefined,
      link: mode === "online" ? link : undefined,
      capacity: capacity ? Number(capacity) : null,
      lookingFor,
      tags: tagList,
    });

    if (!result.ok) {
      setSaving(false);
      setError(result.message);
      return;
    }

    router.push(`/events/${result.data.id}`);
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="pt-safe flex flex-col gap-5 px-4 pb-8">
      <header className="flex items-center gap-3 px-1">
        <Link
          href="/events"
          aria-label="Back to events"
          className="tap grid size-10 place-items-center rounded-full border border-white/8 bg-white/5"
        >
          <ArrowLeft size={19} aria-hidden />
        </Link>
        <div>
          <h1 className="text-lg">Post an event</h1>
          <p className="text-muted text-[12px]">
            Visible to every student in your metro.
          </p>
        </div>
      </header>

      {/* Live preview of the card students will see. */}
      <div
        className={`overflow-hidden rounded-[20px] bg-gradient-to-br ${meta.gradient}`}
      >
        <div className="relative h-[70px] px-4 pt-3">
          <span
            aria-hidden
            className="absolute -right-2 -bottom-6 text-[76px] leading-none opacity-30 select-none"
          >
            {meta.emoji}
          </span>
          <span className="rounded-full bg-black/25 px-2.5 py-1 text-[10px] font-bold tracking-wide text-white uppercase backdrop-blur">
            {meta.label}
          </span>
        </div>
        <div className="bg-[var(--color-surface)] px-4 py-3">
          <p className="text-[15px] font-extrabold">
            {title.trim() || "Your event title"}
          </p>
          <p className="text-muted mt-0.5 text-[11px]">
            {startsAt ? startsAt.replace("T", " · ") : "Pick a date"} · by {hostName}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <Label>Event type</Label>
        <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4">
          {EVENT_KINDS.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => setKind(option.value)}
              aria-pressed={kind === option.value}
              className={[
                "tap flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-semibold",
                kind === option.value
                  ? "bg-ink text-canvas"
                  : "text-muted border border-white/8 bg-white/4",
              ].join(" ")}
            >
              <span aria-hidden>{option.emoji}</span>
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <Field label="Title">
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value.slice(0, 120))}
          placeholder="Looking for a Flutter dev for SIH"
          className={inputClass}
          required
          minLength={4}
        />
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Starts">
          <input
            type="datetime-local"
            value={startsAt}
            onChange={(event) => setStartsAt(event.target.value)}
            className={inputClass}
            required
          />
        </Field>
        <Field label="Ends (optional)">
          <input
            type="datetime-local"
            value={endsAt}
            onChange={(event) => setEndsAt(event.target.value)}
            className={inputClass}
          />
        </Field>
      </div>

      <div className="flex flex-col gap-2">
        <Label>How is it happening?</Label>
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setMode("offline")}
            aria-pressed={mode === "offline"}
            className={[
              "tap flex h-11 items-center justify-center gap-2 rounded-2xl text-[13px] font-semibold",
              mode === "offline"
                ? "bg-accent/15 text-accent border-accent/40 border"
                : "text-muted border border-white/8 bg-white/4",
            ].join(" ")}
          >
            <MapPin size={15} aria-hidden /> In person
          </button>
          <button
            type="button"
            onClick={() => setMode("online")}
            aria-pressed={mode === "online"}
            className={[
              "tap flex h-11 items-center justify-center gap-2 rounded-2xl text-[13px] font-semibold",
              mode === "online"
                ? "bg-accent/15 text-accent border-accent/40 border"
                : "text-muted border border-white/8 bg-white/4",
            ].join(" ")}
          >
            <Video size={15} aria-hidden /> Online
          </button>
        </div>
      </div>

      {mode === "offline" ? (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Venue">
            <input
              value={venue}
              onChange={(event) => setVenue(event.target.value.slice(0, 120))}
              placeholder="Seminar hall 2"
              className={inputClass}
            />
          </Field>
          <Field label="City">
            <input
              value={city}
              onChange={(event) => setCity(event.target.value.slice(0, 60))}
              placeholder="Bengaluru"
              className={inputClass}
            />
          </Field>
        </div>
      ) : (
        <Field label="Link">
          <input
            value={link}
            onChange={(event) => setLink(event.target.value.slice(0, 300))}
            placeholder="https://meet.google.com/..."
            className={inputClass}
            type="url"
          />
        </Field>
      )}

      <div className="grid grid-cols-2 gap-3">
        <Field label="Seats (optional)">
          <input
            value={capacity}
            onChange={(event) => setCapacity(event.target.value.replace(/\D/g, ""))}
            inputMode="numeric"
            placeholder="40"
            className={inputClass}
          />
        </Field>
        <Field label="Tags (comma separated)">
          <input
            value={tags}
            onChange={(event) => setTags(event.target.value)}
            placeholder="flutter, sih"
            className={inputClass}
          />
        </Field>
      </div>

      <div className="flex flex-col gap-2">
        <Label>What are you looking for?</Label>
        <div className="flex flex-wrap gap-2">
          {LOOKING_FOR.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => setLookingFor(option.value)}
              aria-pressed={lookingFor === option.value}
              className={[
                "tap h-9 rounded-full px-3.5 text-[12px] font-semibold",
                lookingFor === option.value
                  ? "bg-ink text-canvas"
                  : "text-muted border border-white/8 bg-white/4",
              ].join(" ")}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <Field label="Details">
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value.slice(0, 2000))}
          rows={5}
          placeholder="What's the plan, who should come, what should they bring?"
          className={`${inputClass} h-auto resize-none py-3`}
          required
          minLength={10}
        />
      </Field>

      {error ? (
        <p role="alert" className="bg-danger/10 text-danger rounded-xl px-3 py-2 text-sm">
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={saving}
        className="accent-gradient text-canvas tap flex h-13 items-center justify-center gap-2 rounded-full text-[15px] font-bold disabled:opacity-60"
      >
        {saving ? (
          <Loader2 size={18} className="animate-spin" aria-hidden />
        ) : (
          <Sparkles size={17} aria-hidden />
        )}
        Publish event
      </button>
      <p className="text-disabled text-center text-[11px]">
        You can remove it any time from the event page.
      </p>
    </form>
  );
}

const inputClass =
  "h-12 w-full rounded-2xl border border-white/8 bg-white/5 px-4 text-[15px] text-ink placeholder:text-[var(--color-disabled)] focus:border-[var(--color-accent)]/60 focus:outline-none";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <Label>{label}</Label>
      {children}
    </label>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-muted text-[11px] font-bold tracking-[0.12em] uppercase">
      {children}
    </span>
  );
}
