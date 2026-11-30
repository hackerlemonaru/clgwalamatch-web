"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { X } from "lucide-react";

export function MessageActions({ messageId, body }: { messageId: string; body: string }) {
  const router = useRouter();
  const [mode, setMode] = useState<"edit" | "delete" | null>(null);
  const [text, setText] = useState(body);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!mode) return;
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
        body: JSON.stringify(
          mode === "edit"
            ? { action: "edit_message", messageId, body: text, reason }
            : { action: "delete_message", messageId, reason },
        ),
      });
      if (!response.ok) {
        setError("That didn't go through.");
        return;
      }
      setMode(null);
      router.refresh();
    } catch {
      setError("No connection. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <span className="flex gap-1.5">
        <button
          type="button"
          onClick={() => setMode("edit")}
          className="rounded border border-[var(--color-line)] px-1.5 py-0.5 text-[9.5px] font-bold"
        >
          Edit
        </button>
        <button
          type="button"
          onClick={() => setMode("delete")}
          className="rounded border border-[var(--color-danger)]/40 px-1.5 py-0.5 text-[9.5px] font-bold text-[var(--color-danger)]"
        >
          Delete
        </button>
      </span>

      {mode ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-2xl border border-[var(--color-line)] bg-[var(--color-surface)] p-4 text-left">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-[14px] font-bold">
                {mode === "edit" ? "Edit message" : "Delete message"}
              </h3>
              <button type="button" onClick={() => setMode(null)} aria-label="Close">
                <X size={15} aria-hidden />
              </button>
            </div>
            {mode === "edit" ? (
              <textarea
                value={text}
                onChange={(event) => setText(event.target.value.slice(0, 2000))}
                rows={4}
                className="w-full rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 text-[12px] focus:outline-none"
              />
            ) : (
              <p className="text-[12px] text-[var(--color-muted)]">
                This is a hard delete. The audit row keeps who, when and why.
              </p>
            )}
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value.slice(0, 500))}
              rows={2}
              placeholder="Reason (required)"
              className="mt-2 w-full rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 text-[12px] focus:outline-none"
            />
            {error ? (
              <p className="mt-1 text-[11px] text-[var(--color-danger)]">{error}</p>
            ) : null}
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void submit()}
                className="h-9 flex-1 rounded-xl bg-[var(--color-accent)] text-[12px] font-bold text-[var(--color-canvas)] disabled:opacity-60"
              >
                {busy ? "Saving…" : "Confirm"}
              </button>
              <button
                type="button"
                onClick={() => setMode(null)}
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
