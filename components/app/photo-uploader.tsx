"use client";

import { Camera, Loader2, Plus, Star, Trash2 } from "lucide-react";
import Image from "next/image";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { deletePhoto, makePrimaryPhoto } from "@/server/actions/photos";

type Photo = { id: string; url: string };

/**
 * Uploads straight to our route handler, which streams the bytes to R2. No
 * presigned URL in the browser, no bucket key in the client, no CORS.
 */
export function PhotoUploader({
  initial,
  max = 6,
  hint,
  onChange,
}: {
  initial: Photo[];
  max?: number;
  hint?: string;
  onChange?: (photos: Photo[]) => void;
}) {
  const [photos, setPhotos] = useState<Photo[]>(initial);

  function update(next: Photo[]) {
    setPhotos(next);
    onChange?.(next);
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function upload(file: File) {
    setBusy(true);
    setError(null);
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
      <div className="grid grid-cols-3 gap-2">
        {photos.map((photo, index) => (
          <div
            key={photo.id}
            className="bg-raised relative aspect-[4/5] overflow-hidden rounded-xl"
          >
            <Image
              src={photo.url}
              alt={`Your photo ${index + 1}`}
              fill
              sizes="120px"
              className="object-cover"
            />
            {index === 0 ? (
              <span className="bg-accent text-canvas absolute top-1 left-1 rounded-full px-2 py-0.5 text-[10px] font-bold">
                Main
              </span>
            ) : (
              <button
                type="button"
                onClick={() => makePrimary(photo.id)}
                aria-label="Make this the main photo"
                className="absolute top-1 left-1 grid size-7 place-items-center rounded-full bg-black/60 text-white"
              >
                <Star size={13} aria-hidden />
              </button>
            )}
            <button
              type="button"
              onClick={() => remove(photo.id)}
              aria-label={`Remove photo ${index + 1}`}
              className="absolute top-1 right-1 grid size-7 place-items-center rounded-full bg-black/60 text-white"
            >
              <Trash2 size={13} aria-hidden />
            </button>
          </div>
        ))}

        {photos.length < max ? (
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
            className="border-line text-muted hover:text-ink flex aspect-[4/5] flex-col items-center justify-center gap-1 rounded-xl border border-dashed text-xs disabled:opacity-60"
          >
            {busy ? (
              <Loader2 size={18} className="animate-spin" aria-hidden />
            ) : (
              <Plus size={18} aria-hidden />
            )}
            {busy ? "Uploading" : "Add"}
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

      <p className="text-disabled flex items-center gap-1.5 text-xs">
        <Camera size={13} aria-hidden />
        {hint ?? "First photo is your main. JPG/PNG/WebP, up to 8 MB each."}
      </p>

      {error ? (
        <p role="alert" className="bg-danger/10 text-danger rounded-xl px-3 py-2 text-xs">
          {error}
        </p>
      ) : null}

      {photos.length === 0 ? (
        <Button variant="ghost" onClick={() => inputRef.current?.click()} disabled={busy}>
          Choose a photo
        </Button>
      ) : null}
    </div>
  );
}
