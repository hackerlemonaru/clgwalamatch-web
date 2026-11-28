"use client";

import { AnimatePresence, motion } from "framer-motion";
import {
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

/**
 * Custom date + time picker.
 *
 * The native `datetime-local` control renders as a white OS dialog on Android
 * and an unstyleable grey box on desktop — it looked like a different app. This
 * one is built from the same tokens as everything else: a month grid, a few
 * shortcuts a student actually uses, and pill-based time.
 *
 * Value is the same `YYYY-MM-DDTHH:mm` local string the form already used, so
 * nothing downstream changes.
 */

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function toValue(date: Date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function parse(value: string): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function sameDay(a: Date, b: Date) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function DateTimeField({
  label,
  value,
  onChange,
  min,
  placeholder = "Pick a date",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Earliest allowed value, same format. Defaults to "any time from an hour ago". */
  min?: string;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const selected = parse(value);

  // Opening a tall panel at the bottom of a form should bring it into view.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      root.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, 260);
    return () => window.clearTimeout(timer);
  }, [open]);

  const [month, setMonth] = useState(() => {
    const base = selected ?? new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });

  const days = useMemo(() => {
    const first = new Date(month.getFullYear(), month.getMonth(), 1);
    const lead = first.getDay();
    const cells: (Date | null)[] = Array.from({ length: lead }, () => null);
    const total = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    for (let day = 1; day <= total; day += 1) {
      cells.push(new Date(month.getFullYear(), month.getMonth(), day));
    }
    while (cells.length % 7 !== 0) cells.push(null);
    return cells;
  }, [month]);

  const floor = min ? parse(min) : null;
  const hour24 = selected?.getHours() ?? 18;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const isPm = hour24 >= 12;

  function commit(date: Date) {
    onChange(toValue(date));
  }

  function pickDay(day: Date) {
    const next = new Date(day);
    next.setHours(hour24, selected?.getMinutes() ?? 0, 0, 0);
    commit(next);
  }

  function setHour(newHour12: number, pm = isPm) {
    const base = selected ?? new Date();
    const next = new Date(base);
    const normalized = newHour12 % 12;
    next.setHours(pm ? normalized + 12 : normalized, base.getMinutes(), 0, 0);
    commit(next);
  }

  function setMinute(minute: number) {
    const base = selected ?? new Date();
    const next = new Date(base);
    next.setMinutes(minute, 0, 0);
    commit(next);
  }

  function shortcut(daysAhead: number, label?: string) {
    const next = new Date();
    next.setDate(next.getDate() + daysAhead);
    next.setHours(selected?.getHours() ?? 18, 0, 0, 0);
    setMonth(new Date(next.getFullYear(), next.getMonth(), 1));
    commit(next);
    if (label) setOpen(true);
  }

  const today = new Date();
  const summary = selected
    ? `${selected.toLocaleDateString("en-IN", {
        weekday: "short",
        day: "numeric",
        month: "short",
      })} · ${selected.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}`
    : placeholder;

  return (
    <div ref={root} className="flex flex-col gap-1.5">
      <span className="text-muted text-[11px] font-bold tracking-[0.12em] uppercase">
        {label}
      </span>

      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className={[
          "tap flex h-12 w-full items-center gap-2 rounded-2xl border px-3.5 text-left text-[13.5px] font-semibold",
          open
            ? "border-[var(--color-accent)]/50 bg-white/6"
            : "border-white/8 bg-white/5",
          selected ? "text-[var(--color-ink)]" : "text-[var(--color-disabled)]",
        ].join(" ")}
      >
        <CalendarDays size={15} className="text-accent shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        <ChevronDown
          size={15}
          className={[
            "text-muted shrink-0 transition-transform",
            open ? "rotate-180" : "",
          ].join(" ")}
          aria-hidden
        />
      </button>

      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <div className="mt-1 rounded-[20px] border border-white/10 bg-[var(--color-surface)] p-3">
              {/* Shortcuts first: most events are "tomorrow" or "this weekend". */}
              <div className="no-scrollbar -mx-1 mb-3 flex gap-1.5 overflow-x-auto px-1">
                {[
                  { label: "Today", days: 0 },
                  { label: "Tomorrow", days: 1 },
                  { label: "In 3 days", days: 3 },
                  { label: "Next week", days: 7 },
                ].map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    onClick={() => shortcut(option.days)}
                    className="tap h-8 shrink-0 rounded-full border border-white/8 bg-white/4 px-3 text-[11px] font-semibold text-[var(--color-muted)]"
                  >
                    {option.label}
                  </button>
                ))}
              </div>

              <div className="mb-1.5 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() =>
                    setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))
                  }
                  aria-label="Previous month"
                  className="tap grid size-8 place-items-center rounded-full bg-white/6"
                >
                  <ChevronLeft size={15} aria-hidden />
                </button>
                <p className="text-[13px] font-bold">
                  {MONTHS[month.getMonth()]} {month.getFullYear()}
                </p>
                <button
                  type="button"
                  onClick={() =>
                    setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))
                  }
                  aria-label="Next month"
                  className="tap grid size-8 place-items-center rounded-full bg-white/6"
                >
                  <ChevronRight size={15} aria-hidden />
                </button>
              </div>

              <div className="grid grid-cols-7 gap-0.5 text-center">
                {WEEKDAYS.map((day) => (
                  <span
                    key={day}
                    className="text-disabled py-1 text-[10px] font-bold tracking-wide uppercase"
                  >
                    {day}
                  </span>
                ))}
                {days.map((day, index) => {
                  if (!day) return <span key={`empty-${index}`} />;
                  const isSelected = selected ? sameDay(day, selected) : false;
                  const isToday = sameDay(day, today);
                  const disabled = floor
                    ? new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59) <
                      floor
                    : false;
                  return (
                    <button
                      key={day.toISOString()}
                      type="button"
                      disabled={disabled}
                      onClick={() => pickDay(day)}
                      className={[
                        "tap relative grid aspect-square place-items-center rounded-[12px] text-[12.5px] font-semibold",
                        isSelected
                          ? "accent-gradient font-extrabold text-white"
                          : disabled
                            ? "text-[var(--color-disabled)]/40"
                            : "text-[var(--color-ink)]/85 active:bg-white/8",
                        isToday && !isSelected ? "ring-1 ring-white/20 ring-inset" : "",
                      ].join(" ")}
                    >
                      {day.getDate()}
                    </button>
                  );
                })}
              </div>

              <div className="mt-3 border-t border-white/8 pt-3">
                <p className="text-muted mb-2 flex items-center gap-1.5 text-[10px] font-bold tracking-[0.12em] uppercase">
                  <Clock size={11} aria-hidden /> Start time
                </p>
                <div className="grid grid-cols-6 gap-1">
                  {Array.from({ length: 12 }, (_, index) => index + 1).map((hour) => (
                    <button
                      key={hour}
                      type="button"
                      onClick={() => setHour(hour)}
                      aria-pressed={hour12 === hour}
                      className={[
                        "tap h-8 rounded-lg text-[12px] font-bold",
                        hour12 === hour
                          ? "bg-ink text-canvas"
                          : "bg-white/5 text-[var(--color-muted)]",
                      ].join(" ")}
                    >
                      {hour}
                    </button>
                  ))}
                </div>
                <div className="mt-1.5 flex gap-1.5">
                  {[0, 15, 30, 45].map((minute) => (
                    <button
                      key={minute}
                      type="button"
                      onClick={() => setMinute(minute)}
                      aria-pressed={(selected?.getMinutes() ?? 0) === minute}
                      className={[
                        "tap h-8 flex-1 rounded-lg text-[11.5px] font-bold",
                        (selected?.getMinutes() ?? 0) === minute
                          ? "bg-ink text-canvas"
                          : "bg-white/5 text-[var(--color-muted)]",
                      ].join(" ")}
                    >
                      :{pad(minute)}
                    </button>
                  ))}
                  <div className="flex flex-1 gap-1">
                    {[false, true].map((pm) => (
                      <button
                        key={String(pm)}
                        type="button"
                        onClick={() => setHour(hour12, pm)}
                        aria-pressed={isPm === pm}
                        className={[
                          "tap h-8 flex-1 rounded-lg text-[11px] font-bold",
                          isPm === pm
                            ? "bg-ink text-canvas"
                            : "bg-white/5 text-[var(--color-muted)]",
                        ].join(" ")}
                      >
                        {pm ? "PM" : "AM"}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  if (!selected) shortcut(1);
                  setOpen(false);
                }}
                className="accent-gradient text-canvas tap mt-3 flex h-10 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-bold"
              >
                <Check size={14} aria-hidden /> Done
              </button>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
