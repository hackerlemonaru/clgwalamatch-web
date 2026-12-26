"use client";

import { ChevronDown } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { OptionSheet, type PickerOption } from "./option-sheet";

const MIN_AGE = 18;
const MAX_AGE_YEARS = 100;

function pad(value: string) {
  return value.padStart(2, "0");
}

/** Turns the three boxes into YYYY-MM-DD, or "" while incomplete / invalid. */
function toIso(day: string, month: string, year: string): string {
  if (day.length === 0 || month.length === 0 || year.length !== 4) return "";
  const d = Number(day);
  const m = Number(month);
  const y = Number(year);
  if (!Number.isInteger(d) || !Number.isInteger(m)) return "";
  if (d < 1 || d > 31 || m < 1 || m > 12 || y < 1900) return "";
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    return "";
  }
  return `${y}-${pad(month)}-${pad(day)}`;
}

function boxClass(error: boolean) {
  return [
    "bg-surface text-ink placeholder:text-disabled focus:border-accent h-12 w-full min-w-0 rounded-xl border px-2 text-center text-[17px] font-semibold tracking-wide focus:outline-none",
    error ? "border-danger" : "border-line",
  ].join(" ");
}

/**
 * Day, month and year in three boxes: day and month are typed in, the year
 * opens the themed OptionSheet. This replaces the native date input, whose
 * white OS calendar dialog did not match the app.
 */
export function DobField({
  label = "Date of birth",
  value,
  onChange,
  error,
  name = "dob",
}: {
  label?: string;
  /** YYYY-MM-DD, or "" when incomplete. */
  value: string;
  onChange: (value: string) => void;
  error?: string;
  name?: string;
}) {
  const baseId = useId();
  const initial =
    value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split("-") : ["", "", ""];
  const [day, setDay] = useState(initial[2] ?? "");
  const [month, setMonth] = useState(initial[1] ?? "");
  const [year, setYear] = useState(initial[0] ?? "");
  const [yearOpen, setYearOpen] = useState(false);
  const monthRef = useRef<HTMLInputElement>(null);

  const years = useMemo<PickerOption[]>(() => {
    const thisYear = new Date().getFullYear();
    const maxYear = thisYear - MIN_AGE;
    const minYear = thisYear - MAX_AGE_YEARS;
    const options: PickerOption[] = [];
    for (let y = maxYear; y >= minYear; y -= 1) {
      options.push({ value: String(y), label: String(y) });
    }
    return options;
  }, []);

  const iso = toIso(day, month, year);
  const complete = day.length === 2 && month.length === 2 && year.length === 4;
  const invalidDate = complete && !iso;
  const shownError =
    error ??
    (invalidDate ? "That date doesn't exist. Check the day and month." : undefined);

  function update(next: { day?: string; month?: string; year?: string }) {
    const nextDay = next.day ?? day;
    const nextMonth = next.month ?? month;
    const nextYear = next.year ?? year;
    setDay(nextDay);
    setMonth(nextMonth);
    setYear(nextYear);
    onChange(toIso(nextDay, nextMonth, nextYear));
  }

  function onDay(raw: string) {
    const digits = raw.replace(/\D/g, "").slice(0, 2);
    update({ day: digits });
    if (digits.length === 2) monthRef.current?.focus();
  }

  function onMonth(raw: string) {
    const digits = raw.replace(/\D/g, "").slice(0, 2);
    update({ month: digits });
  }

  return (
    <div className="flex flex-col gap-1.5">
      <span id={`${baseId}-label`} className="text-muted text-sm font-medium">
        {label}
      </span>

      <div
        className="grid grid-cols-[1fr_1fr_1.35fr] gap-2"
        role="group"
        aria-labelledby={`${baseId}-label`}
      >
        <input
          aria-label="Day of birth"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="bday-day"
          placeholder="DD"
          maxLength={2}
          value={day}
          onChange={(event) => onDay(event.target.value)}
          aria-invalid={shownError ? true : undefined}
          className={boxClass(Boolean(shownError))}
        />
        <input
          ref={monthRef}
          aria-label="Month of birth"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="bday-month"
          placeholder="MM"
          maxLength={2}
          value={month}
          onChange={(event) => onMonth(event.target.value)}
          aria-invalid={shownError ? true : undefined}
          className={boxClass(Boolean(shownError))}
        />
        <button
          type="button"
          aria-label="Birth year"
          aria-haspopup="dialog"
          aria-expanded={yearOpen}
          onClick={() => setYearOpen(true)}
          className={[
            boxClass(Boolean(shownError)),
            "flex items-center justify-between gap-1 px-3 tracking-normal",
          ].join(" ")}
        >
          <span
            className={
              year
                ? "text-ink text-[17px] font-semibold"
                : "text-disabled text-[15px] font-medium"
            }
          >
            {year || "YYYY"}
          </span>
          <ChevronDown size={15} className="text-accent shrink-0" aria-hidden />
        </button>
      </div>

      <input type="hidden" name={name} value={iso} />

      {shownError ? (
        <p role="alert" className="text-danger text-xs">
          {shownError}
        </p>
      ) : null}

      <OptionSheet
        open={yearOpen}
        onClose={() => setYearOpen(false)}
        title="Birth year"
        options={years}
        value={year}
        onSelect={(next) => {
          setYearOpen(false);
          update({ year: next });
        }}
      />
    </div>
  );
}
