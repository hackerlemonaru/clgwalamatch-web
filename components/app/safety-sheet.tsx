"use client";

import { Flag, ShieldOff } from "lucide-react";
import { useState } from "react";
import { Sheet } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { blockUser, reportUser } from "@/server/actions/discovery";

const REASONS = [
  { value: "fake_profile", label: "Fake profile or catfishing" },
  { value: "harassment", label: "Creepy or harassing behaviour" },
  { value: "nudity", label: "Nudity or explicit photos" },
  { value: "spam", label: "Spam, selling something" },
  { value: "underage", label: "Looks under 18" },
  { value: "other", label: "Something else" },
] as const;

type Reason = (typeof REASONS)[number]["value"];

/**
 * One sheet for report + block, used on the discover card, in a match and in a
 * chat. Safety is never behind a paywall and never more than two taps away.
 */
export function SafetySheet({
  open,
  onClose,
  targetId,
  targetName,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  targetId: string;
  targetName: string;
  onDone?: (action: "reported" | "blocked") => void;
}) {
  const [reason, setReason] = useState<Reason>("harassment");
  const [details, setDetails] = useState("");
  const [alsoBlock, setAlsoBlock] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submitReport() {
    setBusy(true);
    setError(null);
    const result = await reportUser({ targetId, reason, details, alsoBlock });
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    onDone?.(alsoBlock ? "blocked" : "reported");
    onClose();
  }

  async function blockOnly() {
    setBusy(true);
    setError(null);
    const result = await blockUser({ targetId });
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    onDone?.("blocked");
    onClose();
  }

  return (
    <Sheet open={open} onClose={onClose} title={`Report or block ${targetName}`}>
      <div className="flex flex-col gap-4">
        <fieldset className="flex flex-col gap-1">
          <legend className="text-muted mb-2 text-sm font-medium">What happened?</legend>
          {REASONS.map((option) => (
            <label
              key={option.value}
              className="flex min-h-11 items-center gap-3 rounded-xl px-2 text-sm"
            >
              <input
                type="radio"
                name="reason"
                value={option.value}
                checked={reason === option.value}
                onChange={() => setReason(option.value)}
                className="size-4 accent-[var(--color-accent)]"
              />
              {option.label}
            </label>
          ))}
        </fieldset>

        <label className="flex flex-col gap-1.5">
          <span className="text-muted text-sm font-medium">
            Anything else? (optional)
          </span>
          <textarea
            value={details}
            onChange={(event) => setDetails(event.target.value.slice(0, 500))}
            rows={2}
            className="bg-raised border-line focus:border-accent rounded-xl border px-4 py-3 text-sm focus:outline-none"
            placeholder="Only the moderation team reads this."
          />
        </label>

        <label className="flex items-center gap-3 text-sm">
          <input
            type="checkbox"
            checked={alsoBlock}
            onChange={(event) => setAlsoBlock(event.target.checked)}
            className="size-4 accent-[var(--color-accent)]"
          />
          Block {targetName} too — you won&apos;t see each other again.
        </label>

        {error ? (
          <p
            role="alert"
            className="bg-danger/10 text-danger rounded-xl px-4 py-3 text-sm"
          >
            {error}
          </p>
        ) : null}

        <Button onClick={submitReport} loading={busy} fullWidth>
          <Flag size={18} aria-hidden /> Send report
        </Button>
        <Button variant="ghost" onClick={blockOnly} disabled={busy} fullWidth>
          <ShieldOff size={18} aria-hidden /> Just block
        </Button>
        <p className="text-disabled text-center text-xs">
          Reports are reviewed by a human. Blocking takes effect immediately.
        </p>
      </div>
    </Sheet>
  );
}
