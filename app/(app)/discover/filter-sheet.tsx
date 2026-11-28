"use client";

import { Loader2, SlidersHorizontal } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Sheet } from "@/components/ui/sheet";
import { updateProfile } from "@/server/actions/profile";

const INTENTS = [
  { value: "dating", label: "Dating" },
  { value: "friends", label: "Friends" },
  { value: "see-where-it-goes", label: "Both" },
] as const;

const PRESETS = [
  { label: "18–21", min: 18, max: 21 },
  { label: "19–24", min: 19, max: 24 },
  { label: "21–28", min: 21, max: 28 },
  { label: "Everyone", min: 18, max: 45 },
] as const;

/**
 * The range/looking-for controls that used to be buried at the bottom of the
 * Profile form. Reachable from the Discover header, which is where a student
 * actually notices the deck running dry.
 */
export function FilterSheet({
  open,
  onClose,
  ageMin,
  ageMax,
  intent,
}: {
  open: boolean;
  onClose: () => void;
  ageMin: number;
  ageMax: number;
  intent: string;
}) {
  const router = useRouter();
  const [min, setMin] = useState(ageMin);
  const [max, setMax] = useState(ageMax);
  const [lookingFor, setLookingFor] = useState(intent);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  function apply() {
    setSaving(true);
    void updateProfile({
      ageMin: min,
      ageMax: Math.max(max, min),
      lookingFor: lookingFor as "dating" | "friends" | "see-where-it-goes",
    }).then((result) => {
      setSaving(false);
      if (!result.ok) return;
      setSaved(true);
      router.refresh();
      window.setTimeout(() => {
        setSaved(false);
        onClose();
      }, 550);
    });
  }

  return (
    <Sheet open={open} onClose={onClose} title="Who you see">
      <div className="flex flex-col gap-6 pb-2">
        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between">
            <p className="text-muted flex items-center gap-1.5 text-[11px] font-bold tracking-[0.12em] uppercase">
              <SlidersHorizontal size={12} aria-hidden /> Age range
            </p>
            <p className="text-lg font-extrabold">
              {min}–{max}
            </p>
          </div>

          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-muted text-[11px]">Youngest</span>
              <input
                type="range"
                min={18}
                max={45}
                value={min}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setMin(next);
                  if (next > max) setMax(next);
                }}
                className="h-1.5 w-full accent-[var(--color-accent)]"
                aria-label="Youngest age"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-muted text-[11px]">Oldest</span>
              <input
                type="range"
                min={18}
                max={45}
                value={max}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setMax(next);
                  if (next < min) setMin(next);
                }}
                className="h-1.5 w-full accent-[var(--color-accent)]"
                aria-label="Oldest age"
              />
            </label>
          </div>

          <div className="flex flex-wrap gap-2">
            {PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  setMin(preset.min);
                  setMax(preset.max);
                }}
                className={[
                  "tap h-8 rounded-full px-3 text-[12px] font-semibold",
                  preset.min === min && preset.max === max
                    ? "bg-ink text-canvas"
                    : "text-muted border border-white/10 bg-white/4",
                ].join(" ")}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <p className="text-muted text-[11px] font-bold tracking-[0.12em] uppercase">
            Here for
          </p>
          <div className="grid grid-cols-3 gap-1 rounded-full border border-white/8 bg-white/4 p-1">
            {INTENTS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setLookingFor(option.value)}
                aria-pressed={lookingFor === option.value}
                className={[
                  "tap h-9 rounded-full text-[12px] font-semibold",
                  lookingFor === option.value ? "bg-ink text-canvas" : "text-muted",
                ].join(" ")}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <p className="text-disabled text-[11px] leading-relaxed">
          Your deck always stays inside your metro and your college, so every card is
          someone you could actually meet between lectures.
        </p>

        <button
          type="button"
          onClick={apply}
          disabled={saving}
          className="accent-gradient text-canvas tap flex h-12 items-center justify-center gap-2 rounded-full text-[15px] font-bold disabled:opacity-60"
        >
          {saving ? <Loader2 size={17} className="animate-spin" aria-hidden /> : null}
          {saved ? "Updated" : "Apply to my deck"}
        </button>
      </div>
    </Sheet>
  );
}
