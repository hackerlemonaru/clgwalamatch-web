"use client";

import { Camera, Loader2, Plus, Star, Trash2 } from "lucide-react";
import Image from "next/image";
import { useRef, useState } from "react";
import { deletePhoto, makePrimaryPhoto } from "@/server/actions/photos";

type Photo = { id: string; url: string };

const MAX_BYTES = 8 * 1024 * 1024;

/**
 * Uploads straight to our route handler, which streams the bytes to R2. No
 * presigned URL in the browser, no bucket key in the client, no CORS.
 *
 * The size limit is not advertised up front — a rule printed under a photo grid
 * is noise. It appears only when a photo actually breaks it, with the file's
 * real weight, so the message is about their file and not about our policy.
 */
export function PhotoUploader({
  initial,
  max = 5,
  hint,
  layout = "grid",
  onChange,
}: {
  initial: Photo[];
  max?: number;
  hint?: string;
  /** "strip" is the profile's horizontal film-strip; grid suits onboarding. */
  layout?: "grid" | "strip";
  onChange?: (photos: Photo[]) => void;
}) {
  const strip = layout === "strip";
  const [photos, setPhotos] = useState<Photo[]>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  function update(next: Photo[]) {
    setPhotos(next);
    onChange?.(next);
  }

  async function upload(file: File) {
    setError(null);

    if (photos.length >= max) {
      setError(
        `You've got ${max} photos — that's the limit. Remove one to upload another.`,
      );
      return;
    }

    if (file.size > MAX_BYTES) {
      const size = (file.size / (1024 * 1024)).toFixed(1);
      setError(
        `That photo is ${size} MB, which is over the 8 MB limit. Try a smaller version — a compressed JPEG works fine.`,
      );
      return;
    }

    setBusy(true);
    const body = new FormData();
    body.append("file", file);

    try {
      const response = await fetch("/api/photos", { method: "POST", body });
      const payload = (await response.json()) as
        { ok: true; data: { id: string; url: string } } | { ok: false; message: string };

      if (!response.ok || !payload.ok) {
        setError(payload.ok ? "Upload failed." : payload.message);
        return;
      }
      update([...photos, { id: payload.data.id, url: payload.data.url }]);
    } catch {
      setError("No connection? Try that upload again.");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function remove(id: string) {
    setError(null);
    update(photos.filter((photo) => photo.id !== id));
    const result = await deletePhoto({ photoId: id });
    if (!result.ok) setError(result.message);
  }

  async function makePrimary(id: string) {
    const index = photos.findIndex((photo) => photo.id === id);
    if (index <= 0) return;
    const next = [...photos];
    const [picked] = next.splice(index, 1);
    if (!picked) return;
    update([picked, ...next]);
    await makePrimaryPhoto({ photoId: id });
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        className={
          strip
            ? "no-scrollbar -mx-1 flex snap-x gap-2 overflow-x-auto px-1 pb-1"
            : "grid grid-cols-3 gap-2"
        }
      >
        {photos.map((photo, index) => (
          <div
            key={photo.id}
            className={[
              "relative aspect-[3/4] overflow-hidden rounded-2xl bg-[var(--color-raised)] ring-1 ring-white/8",
              strip ? "w-[112px] shrink-0 snap-start" : "",
            ].join(" ")}
          >
            <Image
              src={photo.url}
              alt={`Your photo ${index + 1}`}
              fill
              sizes="120px"
              className="object-cover"
            />
            <div className="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-black/70 to-transparent" />
            {index === 0 ? (
              <span className="accent-gradient absolute top-1.5 left-1.5 rounded-full px-2 py-0.5 text-[9px] font-extrabold tracking-[0.08em] text-white uppercase">
                Main
              </span>
            ) : (
              <button
                type="button"
                onClick={() => makePrimary(photo.id)}
                aria-label="Make this the profile picture"
                className="absolute top-1.5 left-1.5 grid size-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur"
              >
                <Star size={12} aria-hidden />
              </button>
            )}
            <button
              type="button"
              onClick={() => remove(photo.id)}
              aria-label={`Remove photo ${index + 1}`}
              className="absolute top-1.5 right-1.5 grid size-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur"
            >
              <Trash2 size={12} aria-hidden />
            </button>
            <span className="absolute bottom-1.5 left-2 text-[9px] font-bold text-white/80">
              {index + 1}
            </span>
          </div>
        ))}

        {photos.length < max ? (
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
            className={[
              "tap flex aspect-[3/4] flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-white/12 bg-white/3 text-[11px] font-semibold text-[var(--color-muted)] disabled:opacity-60",
              strip ? "w-[112px] shrink-0 snap-start" : "",
            ].join(" ")}
          >
            {busy ? (
              <Loader2 size={18} className="animate-spin" aria-hidden />
            ) : (
              <span className="grid size-9 place-items-center rounded-full bg-white/6">
                <Plus size={16} aria-hidden />
              </span>
            )}
            {busy ? "Uploading" : "Add photo"}
          </button>
        ) : null}
      </div>

      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/avif"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void upload(file);
        }}
      />

      <div className="flex items-center justify-between gap-2">
        <p className="text-disabled flex items-center gap-1.5 text-[11px]">
          <Camera size={12} aria-hidden />
          {hint ?? "Tap ★ to make a photo your profile picture."}
        </p>
        <p className="text-disabled shrink-0 text-[11px] font-semibold">
          {photos.length}/{max}
        </p>
      </div>

      {error ? (
        <p role="alert" className="bg-danger/10 text-danger rounded-xl px-3 py-2 text-xs">
          {error}
        </p>
      ) : null}
    </div>
  );
}
