"use client";

import { Camera, Loader2, Pencil, Trash2 } from "lucide-react";
import Image from "next/image";
import { useRef, useState } from "react";

const MAX_BYTES = 8 * 1024 * 1024;

/**
 * Cover photo picker.
 *
 * The banner is edited from the banner itself — a small camera button in the
 * corner, the way a cover photo works everywhere people actually change one.
 * Nothing about the photo limit is printed on the page; it only speaks up when
 * a file breaks it, and then with that file's real size.
 */
export function BannerPicker({
  initialUrl,
  fallback,
}: {
  initialUrl: string | null;
  fallback: React.ReactNode;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function upload(file: File) {
    setError(null);
    if (file.size > MAX_BYTES) {
      const size = (file.size / (1024 * 1024)).toFixed(1);
      setError(`That cover is ${size} MB — the limit is 8 MB. Try a smaller version.`);
      return;
    }

    setBusy(true);
    const body = new FormData();
    body.append("file", file);
    try {
      const response = await fetch("/api/banner", { method: "POST", body });
      const payload = (await response.json()) as
        { ok: true; data: { url: string } } | { ok: false; message: string };
      if (!response.ok || !payload.ok) {
        setError(payload.ok ? "Upload failed." : payload.message);
        return;
      }
      setUrl(payload.data.url);
    } catch {
      setError("No connection? Try that upload again.");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function remove() {
    setBusy(true);
    const previous = url;
    setUrl(null);
    const response = await fetch("/api/banner", { method: "DELETE" });
    setBusy(false);
    if (!response.ok) {
      setUrl(previous);
      setError("Couldn't remove the cover. Try again.");
    }
  }

  return (
    <div className="relative h-[216px] w-full overflow-hidden">
      {url ? (
        <Image
          src={url}
          alt=""
          fill
          sizes="430px"
          priority
          className="scale-105 object-cover"
        />
      ) : (
        fallback
      )}
      <div className="absolute inset-0 bg-gradient-to-t from-[var(--color-canvas)] via-[var(--color-canvas)]/40 to-transparent" />
      <div className="absolute inset-x-0 top-0 h-20 bg-gradient-to-b from-black/45 to-transparent" />

      {/* Bottom-right: the top-left/top-right belongs to the profile header. */}
      <div className="absolute right-2.5 bottom-24 flex gap-1.5">
        {url ? (
          <button
            type="button"
            onClick={() => void remove()}
            disabled={busy}
            aria-label="Remove cover photo"
            className="grid size-8 place-items-center rounded-full border border-white/15 bg-black/40 text-white/85 backdrop-blur-md"
          >
            <Trash2 size={13} aria-hidden />
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={busy}
          aria-label={url ? "Change cover photo" : "Add a cover photo"}
          className="tap flex h-8 items-center gap-1.5 rounded-full border border-white/15 bg-black/40 px-2.5 text-[10.5px] font-bold text-white/90 backdrop-blur-md"
        >
          {busy ? (
            <Loader2 size={12} className="animate-spin" aria-hidden />
          ) : url ? (
            <Pencil size={12} aria-hidden />
          ) : (
            <Camera size={13} aria-hidden />
          )}
          {url ? "Edit" : "Add cover"}
        </button>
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

      {error ? (
        <p
          role="alert"
          className="absolute inset-x-3 bottom-10 rounded-lg bg-black/70 px-2.5 py-1.5 text-[10.5px] font-medium text-white backdrop-blur"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
