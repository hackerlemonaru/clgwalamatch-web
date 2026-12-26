"use client";

import { AnimatePresence, motion } from "framer-motion";
import { Check } from "lucide-react";
import { useEffect } from "react";

export type PickerOption = { value: string; label: string; hint?: string };

/**
 * The app's own picker sheet.
 *
 * A native <select> or date input opens the operating system's white dialog on
 * Android — a bright box punched into an otherwise dark app. This sheet is the
 * replacement: near-black and slightly translucent, spring-animated, with
 * full-width rows that are easy to hit with a thumb.
 */
export function OptionSheet({
  open,
  onClose,
  title,
  options,
  value,
  onSelect,
  columns = 1,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  options: readonly PickerOption[];
  value: string;
  onSelect: (value: string) => void;
  columns?: 1 | 2 | 3;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open ? (
        <div
          className="fixed inset-0 z-[70] flex items-end justify-center"
          role="presentation"
        >
          <motion.button
            type="button"
            aria-label="Close picker"
            onClick={onClose}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="absolute inset-0 bg-black/65 backdrop-blur-[3px]"
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={title}
            initial={{ y: 72, opacity: 0.7 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 72, opacity: 0, transition: { duration: 0.16 } }}
            transition={{ type: "spring", stiffness: 390, damping: 34, mass: 0.9 }}
            className="relative mx-auto w-full max-w-[430px] rounded-t-[30px] border-t border-white/12 px-4 pt-3"
            style={{
              background:
                "linear-gradient(180deg, rgba(34,27,27,0.92) 0%, rgba(18,14,14,0.95) 100%)",
              backdropFilter: "blur(30px) saturate(160%)",
              WebkitBackdropFilter: "blur(30px) saturate(160%)",
              boxShadow:
                "0 -18px 60px rgba(0,0,0,0.65), inset 0 1px 0 rgba(255,255,255,0.10)",
              paddingBottom: "calc(1.1rem + var(--safe-bottom))",
            }}
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/25" aria-hidden />
            <h2 className="text-ink px-2 pb-3 text-center text-[15px] font-bold tracking-tight">
              {title}
            </h2>
            <div
              role="listbox"
              aria-label={title}
              className={
                columns > 1
                  ? "grid max-h-[56dvh] gap-2 overflow-y-auto pb-2"
                  : "flex max-h-[56dvh] flex-col gap-2 overflow-y-auto pb-2"
              }
              style={
                columns > 1
                  ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }
                  : undefined
              }
            >
              {options.map((option) => {
                const active = option.value === value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => onSelect(option.value)}
                    className={[
                      "flex min-h-[54px] w-full items-center justify-between gap-3 rounded-[20px] border px-4 text-left",
                      "transition-[transform,background-color,border-color] duration-150 active:scale-[0.985]",
                      active
                        ? "border-accent/50 bg-accent/12 text-ink"
                        : "text-ink/85 border-white/8 bg-white/[0.045] active:bg-white/[0.09]",
                    ].join(" ")}
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate text-[15px] font-semibold">
                        {option.label}
                      </span>
                      {option.hint ? (
                        <span className="text-muted text-[11px]">{option.hint}</span>
                      ) : null}
                    </span>
                    {active ? (
                      <span className="bg-accent/15 text-accent grid size-6 shrink-0 place-items-center rounded-full">
                        <Check size={14} strokeWidth={2.6} aria-hidden />
                      </span>
                    ) : (
                      <span
                        className="size-6 shrink-0 rounded-full border border-white/10"
                        aria-hidden
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </motion.div>
        </div>
      ) : null}
    </AnimatePresence>
  );
}
