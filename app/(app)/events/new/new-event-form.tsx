"use client";

import {
  ArrowLeft,
  Building2,
  Globe2,
  ImagePlus,
  Loader2,
  MapPin,
  Sparkles,
  Trash2,
  Users,
  Video,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { DateTimeField } from "@/components/ui/date-time-field";
import {
  EVENT_KINDS,
  LOOKING_FOR,
  type EventKind,
  type LookingFor,
  eventKind,
} from "@/lib/events/meta";
import { createEvent } from "@/server/actions/events";

const MAX_BANNER_BYTES = 5 * 1024 * 1024;

/** Local `YYYY-MM-DDTHH:mm`, timezone-correct. */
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
  const [audience, setAudience] = useState<"campus" | "metro">("metro");
  const [banner, setBanner] = useState<{ key: string; url: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const bannerInput = useRef<HTMLInputElement>(null);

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

  const [minStart, setMinStart] = useState("");
  useEffect(() => {
    setMinStart(localStamp(new Date(Date.now() - 60 * 60 * 1000)));
  }, []);

  async function uploadBanner(file: File) {
    setBannerError(null);
    if (file.size > MAX_BANNER_BYTES) {
      const size = (file.size / (1024 * 1024)).toFixed(1);
      setBannerError(`That poster is ${size} MB — the limit is 5 MB.`);
      return;
    }
    setUploading(true);
    const body = new FormData();
    body.append("file", file);
    try {
      const response = await fetch("/api/events/banner", { method: "POST", body });
      const payload = (await response.json()) as
        { ok: true; data: { key: string; url: string } } | { ok: false; message: string };
      if (!response.ok || !payload.ok) {
        setBannerError(payload.ok ? "Upload failed." : payload.message);
        return;
      }
      setBanner({ key: payload.data.key, url: payload.data.url });
    } catch {
      setBannerError("No connection? Try the upload again.");
    } finally {
      setUploading(false);
      if (bannerInput.current) bannerInput.current.value = "";
    }
  }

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
      audience,
      bannerKey: banner?.key ?? null,
    });

    if (!result.ok) {
      setSaving(false);
      setError(result.message);
      return;
    }

    router.push(`/events/${result.data.id}`);
    router.refresh();
  }

  const whenLabel = (() => {
    if (!startsAt) return "Pick a date";
    const date = new Date(startsAt);
    if (Number.isNaN(date.getTime())) return "Pick a date";
    const day = date.toLocaleDateString("en-IN", {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
    const time = date
      .toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })
      .replace(" ", "")
      .toLowerCase();
    return `${day} · ${time}`;
  })();

  return (
    <form onSubmit={submit} className="pt-safe flex flex-col gap-6 px-4 pb-10">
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
          <p className="text-muted text-[12px]">Visible to students in your metro.</p>
        </div>
      </header>

      {/* Poster. Uploading one turns the post from a list row into a card
          students stop on — the single biggest upgrade to a text-only board. */}
      <div className="flex flex-col gap-2">
        <div className="relative h-[168px] overflow-hidden rounded-[24px] border border-white/10">
          {banner ? (
            <Image
              src={banner.url}
              alt=""
              fill
              sizes="430px"
              className="object-cover"
              priority
            />
          ) : (
            <div className={`relative h-full bg-gradient-to-br ${meta.gradient}`}>
              <span
                aria-hidden
                className="absolute -right-3 -bottom-10 text-[130px] leading-none opacity-30 select-none"
              >
                {meta.emoji}
              </span>
            </div>
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/10 to-transparent" />

          <div className="absolute inset-x-3 bottom-3 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <span className="rounded-full bg-black/35 px-2 py-0.5 text-[9.5px] font-bold tracking-wide text-white uppercase backdrop-blur">
                {meta.label}
              </span>
              <p className="mt-1.5 truncate text-[16px] leading-tight font-extrabold text-white">
                {title.trim() || "Your event title"}
              </p>
              <p className="truncate text-[11px] text-white/70">
                {whenLabel} · by {hostName}
              </p>
            </div>

            <div className="flex shrink-0 gap-1.5">
              {banner ? (
                <button
                  type="button"
                  onClick={() => setBanner(null)}
                  aria-label="Remove poster"
                  className="tap grid size-8 place-items-center rounded-full border border-white/20 bg-black/45 text-white/85 backdrop-blur"
                >
                  <Trash2 size={13} aria-hidden />
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => bannerInput.current?.click()}
                disabled={uploading}
                className="tap flex h-8 items-center gap-1.5 rounded-full border border-white/20 bg-black/45 px-2.5 text-[10.5px] font-bold text-white/90 backdrop-blur"
              >
                {uploading ? (
                  <Loader2 size={12} className="animate-spin" aria-hidden />
                ) : (
                  <ImagePlus size={13} aria-hidden />
                )}
                {banner ? "Change" : "Add poster"}
              </button>
            </div>
          </div>
        </div>
        <input
          ref={bannerInput}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/avif"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void uploadBanner(file);
          }}
        />
        {bannerError ? (
          <p role="alert" className="text-[11.5px] text-[var(--color-danger)]">
            {bannerError}
          </p>
        ) : (
          <p className="text-disabled text-[10.5px]">
            JPG, PNG or WebP up to 5 MB. Without one we use the event-type gradient.
          </p>
        )}
      </div>

      <Section title="The basics">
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

        <label className="flex flex-col gap-1.5">
          <Label>Title</Label>
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value.slice(0, 120))}
            placeholder="Looking for a Flutter dev for SIH"
            className={inputClass}
            required
            minLength={4}
          />
        </label>
      </Section>

      <Section title="When">
        {/* Full width each: the calendar panel needs the whole column, and a
            truncated "Sun, 29 N…" is worse than one more row of scroll. */}
        <div className="flex flex-col gap-3">
          <DateTimeField
            label="Starts"
            value={startsAt}
            onChange={(next) => {
              setStartsAt(next);
              // Keep a sane duration: if the end is now before the start, push it 3h.
              const start = new Date(next);
              const end = endsAt ? new Date(endsAt) : null;
              if (!end || end <= start) {
                const pushed = new Date(start);
                pushed.setHours(pushed.getHours() + 3);
                setEndsAt(localStamp(pushed));
              }
            }}
            min={minStart}
          />
          <DateTimeField
            label="Ends (optional)"
            value={endsAt}
            onChange={setEndsAt}
            min={startsAt || minStart}
          />
        </div>
      </Section>

      <Section title="Where">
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

        {mode === "offline" ? (
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <Label>Venue</Label>
              <input
                value={venue}
                onChange={(event) => setVenue(event.target.value.slice(0, 120))}
                placeholder="Seminar hall 2"
                className={inputClass}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <Label>City</Label>
              <input
                value={city}
                onChange={(event) => setCity(event.target.value.slice(0, 60))}
                placeholder="Bengaluru"
                className={inputClass}
              />
            </label>
          </div>
        ) : (
          <label className="flex flex-col gap-1.5">
            <Label>Link</Label>
            <input
              value={link}
              onChange={(event) => setLink(event.target.value.slice(0, 300))}
              placeholder="https://meet.google.com/..."
              className={inputClass}
              type="url"
            />
          </label>
        )}
      </Section>

      <Section title="Who can see it">
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setAudience("campus")}
            aria-pressed={audience === "campus"}
            className={[
              "tap flex flex-col items-start gap-0.5 rounded-2xl border p-3 text-left",
              audience === "campus"
                ? "border-[var(--color-accent)]/45 bg-[var(--color-accent)]/12"
                : "border-white/8 bg-white/4",
            ].join(" ")}
          >
            <Building2 size={16} className="text-accent" aria-hidden />
            <span className="mt-1 text-[12.5px] font-bold">My campus</span>
            <span className="text-muted text-[10.5px] leading-tight">
              Same college only
            </span>
          </button>
          <button
            type="button"
            onClick={() => setAudience("metro")}
            aria-pressed={audience === "metro"}
            className={[
              "tap flex flex-col items-start gap-0.5 rounded-2xl border p-3 text-left",
              audience === "metro"
                ? "border-[var(--color-accent)]/45 bg-[var(--color-accent)]/12"
                : "border-white/8 bg-white/4",
            ].join(" ")}
          >
            <Globe2 size={16} className="text-accent" aria-hidden />
            <span className="mt-1 text-[12.5px] font-bold">Whole metro</span>
            <span className="text-muted text-[10.5px] leading-tight">
              Every campus nearby
            </span>
          </button>
        </div>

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

        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1.5">
            <Label>Seats (optional)</Label>
            <div className="relative">
              <Users
                size={14}
                className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
                aria-hidden
              />
              <input
                value={capacity}
                onChange={(event) => setCapacity(event.target.value.replace(/\D/g, ""))}
                inputMode="numeric"
                placeholder="40"
                className={`${inputClass} pl-9`}
              />
            </div>
          </label>
          <label className="flex flex-col gap-1.5">
            <Label>Tags</Label>
            <input
              value={tags}
              onChange={(event) => setTags(event.target.value)}
              placeholder="flutter, sih"
              className={inputClass}
            />
          </label>
        </div>
      </Section>

      <Section title="Details">
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value.slice(0, 2000))}
          rows={5}
          placeholder="What's the plan, who should come, what should they bring?"
          className={`${inputClass} h-auto resize-none py-3`}
          required
          minLength={10}
        />
      </Section>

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

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="card flex flex-col gap-3 p-4">
      <h2 className="text-muted text-[10.5px] font-bold tracking-[0.16em] uppercase">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-muted text-[11px] font-bold tracking-[0.12em] uppercase">
      {children}
    </span>
  );
}
