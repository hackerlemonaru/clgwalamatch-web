"use client";

import { AnimatePresence, motion } from "framer-motion";
import { Check, ChevronDown } from "lucide-react";
import { useId, useState } from "react";

/**
 * Our own picker instead of a native `<select>`.
 *
 * A native select opens the operating system's white menu, which is exactly
 * what the Year field looked like: a bright rectangle punched into a dark app.
 * This one keeps the same box as every other field, expands inline (so it can
 * never be clipped by a scrolling sheet) and animates on a spring.
 */
export function SelectField({
  value,
  options,
  onChange,
  placeholder = "Choose one",
  columns = 1,
  label,
}: {
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  placeholder?: string;
  /** 1 = a list; 2-3 = a grid of pills, good for short numeric ranges. */
  columns?: number;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const selected = options.find((option) => option.value === value);

  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((previous) => !previous)}
        className="tap flex h-12 w-full items-center justify-between gap-2 rounded-2xl border border-white/10 bg-white/5 px-4 text-left text-[14.5px] font-medium"
      >
        <span className={selected ? "truncate" : "text-disabled truncate"}>
          {selected?.label ?? label ?? placeholder}
        </span>
        <motion.span
          animate={{ rotate: open ? 180 : 0 }}
          transition={{ type: "spring", stiffness: 520, damping: 30 }}
          className="text-muted shrink-0"
        >
          <ChevronDown size={16} aria-hidden />
        </motion.span>
      </button>

      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            id={listId}
            role="listbox"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ type: "spring", stiffness: 460, damping: 38 }}
            className="overflow-hidden"
          >
            <div
              className={columns > 1 ? "grid gap-1.5 pt-1" : "flex flex-col gap-1.5 pt-1"}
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
                    onClick={() => {
                      onChange(option.value);
                      setOpen(false);
                    }}
                    className={[
                      "tap flex h-11 items-center justify-between gap-2 rounded-xl border px-3 text-[13px] font-semibold",
                      active
                        ? "border-[var(--color-accent)]/35 bg-[var(--color-accent)]/12 text-[var(--color-ink)]"
                        : "border-white/8 bg-white/3 text-[var(--color-muted)]",
                    ].join(" ")}
                  >
                    <span className="truncate">{option.label}</span>
                    {active ? (
                      <Check
                        size={14}
                        className="shrink-0 text-[var(--color-accent)]"
                        aria-hidden
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
