"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export function OrphanActions({ orphanId }: { orphanId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function retry() {
    setPending(true);
    setError(null);
    const response = await fetch("/api/admin/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "clean_orphan",
        orphanId,
        reason: "Retry delete from /admin/orphans",
      }),
    });
    const json = (await response.json().catch(() => null)) as {
      ok?: boolean;
      message?: string;
    } | null;
    setPending(false);
    if (!response.ok || !json?.ok) {
      setError(json?.message ?? "Delete failed again — storage is still refusing.");
      return;
    }
    router.refresh();
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={() => void retry()}
        disabled={pending}
        className="rounded-full border border-[var(--color-line)] px-2.5 py-1 text-[11px] font-semibold hover:bg-[var(--color-raised)] disabled:opacity-50"
      >
        {pending ? "Retrying…" : "Retry delete"}
      </button>
      {error ? (
        <span className="max-w-[220px] text-right text-[10px] text-[var(--color-danger)]">
          {error}
        </span>
      ) : null}
    </div>
  );
}
