"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { MoreHorizontal, X } from "lucide-react";

type Status = "active" | "frozen" | "banned";

export function UserRowActions({
  userId,
  email,
  status,
  suspect,
}: {
  userId: string;
  email: string;
  status: Status;
  suspect: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<
    { kind: "status"; status: Status } | { kind: "suspect"; suspect: boolean } | null
  >(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!action) return;
    if (reason.trim().length < 3) {
      setError("A reason is required and goes into the audit log.");
      return;
    }
    setBusy(true);
    setError(null);

    const payload =
      action.kind === "status"
        ? { action: "set_status", userId, status: action.status, reason }
        : { action: "set_suspect", userId, suspect: action.suspect, reason };

    try {
      const response = await fetch("/api/admin/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          message?: string;
        } | null;
        setError(body?.message ?? "That didn't go through.");
        return;
      }
      setAction(null);
      setReason("");
      setOpen(false);
      router.refresh();
    } catch {
      setError("No connection. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const options: { label: string; run: () => void }[] = [
    {
      label: "View chats",
      run: () => router.push(`/admin/chats?user=${userId}`),
    },
    {
      label: "Match with someone",
      run: () => router.push(`/admin/matches?seed=${userId}`),
    },
    {
      label: suspect ? "Clear suspect flag" : "Flag as suspect",
      run: () => setAction({ kind: "suspect", suspect: !suspect }),
    },
    ...(status !== "active"
      ? [
          {
            label: "Reactivate",
            run: () => setAction({ kind: "status", status: "active" as Status }),
          },
        ]
      : []),
    {
      label: "Freeze account",
      run: () => setAction({ kind: "status", status: "frozen" }),
    },
    { label: "Ban account", run: () => setAction({ kind: "status", status: "banned" }) },
  ];

  return (
    <div className="relative">
      <button
        type="button"
        aria-label={`Actions for ${email}`}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="grid size-8 place-items-center rounded-lg border border-[var(--color-line)] text-[var(--color-muted)] hover:text-[var(--color-ink)]"
      >
        <MoreHorizontal size={15} aria-hidden />
      </button>
      {open ? (
        <div className="absolute right-0 z-20 mt-1 w-52 overflow-hidden rounded-xl border border-[var(--color-line)] bg-[var(--color-raised)] shadow-xl">
          {options.map((option) => (
            <button
              key={option.label}
              type="button"
              onClick={() => {
                setOpen(false);
                option.run();
              }}
              className="block w-full px-3 py-2 text-left text-[12px] hover:bg-[var(--color-surface)]"
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}

      {action ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-2xl border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[15px] font-bold">
                  {action.kind === "status"
                    ? action.status === "active"
                      ? "Reactivate this account"
                      : `${action.status === "banned" ? "Ban" : "Freeze"} this account`
                    : action.suspect
                      ? "Flag as suspect"
                      : "Clear the suspect flag"}
                </h3>
                <p className="mt-1 text-[11px] text-[var(--color-muted)]">{email}</p>
              </div>
              <button
                type="button"
                onClick={() => setAction(null)}
                aria-label="Close"
                className="text-[var(--color-muted)]"
              >
                <X size={16} aria-hidden />
              </button>
            </div>
            <label className="text-[11px] font-semibold text-[var(--color-muted)]">
              Reason (required, stored in the audit log)
              <textarea
                value={reason}
                onChange={(event) => setReason(event.target.value.slice(0, 500))}
                rows={3}
                className="mt-1 w-full rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 text-[13px] text-[var(--color-ink)] focus:outline-none"
                placeholder="What did you see?"
              />
            </label>
            {error ? (
              <p className="mt-2 text-[12px] text-[var(--color-danger)]">{error}</p>
            ) : null}
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                onClick={() => void submit()}
                disabled={busy}
                className="h-10 flex-1 rounded-xl bg-[var(--color-accent)] text-[13px] font-bold text-[var(--color-canvas)] disabled:opacity-60"
              >
                {busy ? "Saving…" : "Confirm"}
              </button>
              <button
                type="button"
                onClick={() => setAction(null)}
                className="h-10 flex-1 rounded-xl border border-[var(--color-line)] text-[13px] font-semibold"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
