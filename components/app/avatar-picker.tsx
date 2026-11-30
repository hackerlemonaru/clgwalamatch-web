"use client";

import { Loader2, Pencil, Trash2 } from "lucide-react";
import Image from "next/image";
import { useRef, useState } from "react";
import { downscaleToSquare } from "@/lib/images/downscale";

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * The profile avatar.
 *
 * Display order is avatar → banner → initials, so a student with no avatar yet
 * still sees their cover instead of an empty ring. The pencil badge is the
 * affordance; the file picker is opened by the whole circle.
 */
export function AvatarPicker({
  name,
  initialAvatar,
  banner,
  onSaved,
}: {
  name: string;
  initialAvatar: string | null;
  banner: string | null;
  onSaved?: (url: string | null) => void;
}) {
  const [avatar, setAvatar] = useState(initialAvatar);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const shown = avatar ?? banner;
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");

  async function upload(file: File) {
    setError(null);
    if (file.size > MAX_BYTES) {
      setError("That photo is over 5 MB. Try a smaller one.");
      return;
    }
    setBusy(true);
    try {
      const prepared = await downscaleToSquare(file);
      const body = new FormData();
      body.append("file", prepared);
      const response = await fetch("/api/avatar", { method: "POST", body });
      const payload = (await response.json()) as
        { ok: true; data: { url: string } } | { ok: false; message: string };
      if (!response.ok || !payload.ok) {
        setError(payload.ok ? "Upload failed." : payload.message);
        return;
      }
      setAvatar(payload.data.url);
      onSaved?.(payload.data.url);
    } catch {
      setError("No connection? Try that upload again.");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function remove() {
    setBusy(true);
    const previous = avatar;
    setAvatar(null);
    onSaved?.(null);
    const response = await fetch("/api/avatar", { method: "DELETE" });
    setBusy(false);
    if (!response.ok) {
      setAvatar(previous);
      onSaved?.(previous);
      setError("Couldn't remove that photo. Try again.");
    }
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        aria-label="Change photo"
        title="Change photo"
        className="tap raise-press relative block size-[78px] rounded-full"
      >
        <span
          aria-hidden
          className="absolute inset-0 rounded-full"
          style={{
            backgroundImage:
              "linear-gradient(150deg, color-mix(in oklab, var(--color-accent) 65%, transparent), color-mix(in oklab, var(--color-ember) 55%, transparent))",
          }}
        />
        <span className="absolute inset-[1.5px] overflow-hidden rounded-full bg-[var(--color-surface)] shadow-[0_10px_24px_rgba(0,0,0,0.5)]">
          {shown ? (
            <Image src={shown} alt={name} fill sizes="78px" className="object-cover" />
          ) : (
            <span className="text-muted grid size-full place-items-center text-[20px] font-bold">
              {initials || "?"}
            </span>
          )}
          {busy ? (
            <span className="absolute inset-0 grid place-items-center bg-black/45">
              <Loader2 size={18} className="animate-spin text-white" aria-hidden />
            </span>
          ) : null}
        </span>
      </button>

      {/* The pencil is the signal that the circle is editable. */}
      <span
        aria-hidden
        className="bg-accent text-canvas pointer-events-none absolute -right-0.5 bottom-0 grid size-6 place-items-center rounded-full ring-2 ring-[var(--color-canvas)]"
      >
        <Pencil size={11} />
      </span>

      {avatar ? (
        <button
          type="button"
          onClick={() => void remove()}
          disabled={busy}
          aria-label="Remove profile photo"
          title="Remove profile photo"
          className="absolute -top-1 -right-1 grid size-5 place-items-center rounded-full bg-black/60 text-white/85"
        >
          <Trash2 size={9} aria-hidden />
        </button>
      ) : null}

      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void upload(file);
        }}
      />

      {error ? (
        <p
          role="alert"
          className="absolute top-full left-0 z-10 mt-1 w-[220px] rounded-lg bg-black/80 px-2 py-1 text-[10px] text-white"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
