"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { X } from "lucide-react";

export function MatchActions({ matchId }: { matchId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (reason.trim().length < 3) {
      setError("A reason is required.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "de_match", matchId, reason }),
      });
      if (!response.ok) {
        setError("Couldn't de-match. Try again.");
        return;
      }
      setOpen(false);
      router.refresh();
    } catch {
      setError("No connection. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-lg border border-[var(--color-danger)]/40 px-2 py-1 text-[10px] font-bold text-[var(--color-danger)]"
      >
        De-match
      </button>
      {open ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-2xl border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-[14px] font-bold">De-match these two?</h3>
              <button type="button" onClick={() => setOpen(false)} aria-label="Close">
                <X size={15} aria-hidden />
              </button>
            </div>
            <p className="mb-2 text-[11px] text-[var(--color-muted)]">
              The match and its chat disappear for both people. The audit row keeps the
              reason.
            </p>
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value.slice(0, 500))}
              rows={3}
              placeholder="Reason (required)"
              className="w-full rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 text-[12px] focus:outline-none"
            />
            {error ? (
              <p className="mt-1 text-[11px] text-[var(--color-danger)]">{error}</p>
            ) : null}
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void submit()}
                className="h-9 flex-1 rounded-xl bg-[var(--color-danger)] text-[12px] font-bold text-white disabled:opacity-60"
              >
                {busy ? "Working…" : "De-match"}
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="h-9 flex-1 rounded-xl border border-[var(--color-line)] text-[12px] font-semibold"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
