"use client";

import { motion } from "framer-motion";
import { useCallback, useRef, useState } from "react";

/**
 * Dual-thumb range slider.
 *
 * A native `<input type="range">` cannot show one range with two handles, and
 * stacking two of them looks exactly like what it is: two sliders on top of
 * each other. This is a single glass track with a gradient fill, two thumbs
 * that grow and glow under the finger, and optional ticks behind them.
 *
 * Dragging is pointer-based, so the whole track is a hit target (tap anywhere
 * to move the nearest thumb), and both thumbs stay keyboard reachable.
 */
export function RangeSlider({
  min,
  max,
  step = 1,
  value,
  onChange,
  label,
  format = (n) => String(n),
  ticks,
}: {
  min: number;
  max: number;
  step?: number;
  value: [number, number];
  onChange: (next: [number, number]) => void;
  label: string;
  format?: (value: number) => string;
  ticks?: number[];
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<"lo" | "hi" | null>(null);

  const [lo, hi] = value;
  const span = Math.max(1, max - min);
  const loPct = ((lo - min) / span) * 100;
  const hiPct = ((hi - min) / span) * 100;

  const valueFromClientX = useCallback(
    (clientX: number) => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) return min;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const raw = min + ratio * span;
      return Math.round(raw / step) * step;
    },
    [min, span, step],
  );

  function begin(clientX: number) {
    const next = valueFromClientX(clientX);
    // Grab whichever thumb is nearer, so a tap on the track never jumps both.
    const which: "lo" | "hi" = Math.abs(next - lo) <= Math.abs(next - hi) ? "lo" : "hi";
    setDragging(which);
    apply(which, next);
  }

  function apply(which: "lo" | "hi", next: number) {
    if (which === "lo") {
      onChange([Math.min(next, hi), hi]);
    } else {
      onChange([lo, Math.max(next, lo)]);
    }
  }

  function handleMove(event: React.PointerEvent) {
    if (!dragging) return;
    apply(dragging, valueFromClientX(event.clientX));
  }

  function nudge(which: "lo" | "hi", delta: number) {
    apply(which, (which === "lo" ? lo : hi) + delta * step);
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between">
        <p className="text-muted text-[11px] font-bold tracking-[0.12em] uppercase">
          {label}
        </p>
        <motion.p
          key={`${lo}-${hi}`}
          initial={{ opacity: 0.5, y: 2 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18 }}
          className="text-[13px] font-extrabold tabular-nums"
        >
          {format(lo)}–{format(hi)}
        </motion.p>
      </div>

      <div
        ref={trackRef}
        role="group"
        aria-label={`${label}: ${format(lo)} to ${format(hi)}`}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          begin(event.clientX);
        }}
        onPointerMove={handleMove}
        onPointerUp={() => setDragging(null)}
        onPointerCancel={() => setDragging(null)}
        className="relative flex h-11 touch-none items-center"
      >
        {/* Track: a hairline, not a control panel. The 44px row around it is
            still the real hit target. */}
        <div className="relative h-1.5 w-full overflow-visible rounded-full bg-white/[0.07]">
          {/* Ticks sit behind the fill, barely there — texture, not noise. */}
          {ticks?.map((tick) => (
            <span
              key={tick}
              aria-hidden
              className="absolute top-1/2 h-2 w-px -translate-y-1/2 bg-white/10"
              style={{ left: `${((tick - min) / span) * 100}%` }}
            />
          ))}

          <motion.div
            className="absolute inset-y-0 rounded-full"
            style={{
              backgroundImage:
                "linear-gradient(90deg, #ffa5b4 0%, #ff5d7b 55%, #e84066 100%)",
              boxShadow: "0 0 12px -6px rgba(255,77,109,0.7)",
            }}
            animate={{ left: `${loPct}%`, width: `${Math.max(0, hiPct - loPct)}%` }}
            transition={
              dragging
                ? { type: "tween", duration: 0 }
                : { type: "spring", stiffness: 380, damping: 32 }
            }
          />

          {(["lo", "hi"] as const).map((which) => {
            const pct = which === "lo" ? loPct : hiPct;
            const active = dragging === which;
            return (
              <motion.button
                key={which}
                type="button"
                role="slider"
                aria-label={which === "lo" ? `${label} minimum` : `${label} maximum`}
                aria-valuemin={which === "lo" ? min : lo}
                aria-valuemax={which === "hi" ? max : hi}
                aria-valuenow={which === "lo" ? lo : hi}
                aria-valuetext={format(which === "lo" ? lo : hi)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
                    event.preventDefault();
                    nudge(which, -1);
                  }
                  if (event.key === "ArrowRight" || event.key === "ArrowUp") {
                    event.preventDefault();
                    nudge(which, 1);
                  }
                }}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  event.currentTarget.setPointerCapture(event.pointerId);
                  setDragging(which);
                }}
                onPointerMove={handleMove}
                onPointerUp={() => setDragging(null)}
                onPointerCancel={() => setDragging(null)}
                animate={{
                  left: `${pct}%`,
                  scale: active ? 1.15 : 1,
                }}
                transition={
                  dragging
                    ? { left: { type: "tween", duration: 0 }, scale: { duration: 0.12 } }
                    : { type: "spring", stiffness: 380, damping: 30 }
                }
                className="absolute top-1/2 size-[18px] -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/50 bg-white/90 shadow-[0_2px_10px_rgba(0,0,0,0.55)]"
                style={{ touchAction: "none" }}
              >
                <span
                  aria-hidden
                  className="pointer-events-none absolute top-1/2 left-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--color-accent)]"
                />
                <motion.span
                  aria-hidden
                  animate={{ opacity: active ? 1 : 0, scale: active ? 1 : 0.6 }}
                  className="absolute -inset-2 rounded-full border border-[var(--color-accent)]/40"
                />
              </motion.button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
