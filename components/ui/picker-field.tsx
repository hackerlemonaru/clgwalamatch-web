"use client";

import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { OptionSheet, type PickerOption } from "./option-sheet";

/**
 * A form field that opens the themed OptionSheet instead of a native <select>.
 * Use this anywhere a list has to be chosen inside auth, onboarding or
 * profile forms.
 */
export function PickerField({
  label,
  value,
  options,
  onChange,
  placeholder = "Choose one",
  error,
  name,
  compact = false,
  columns = 1,
}: {
  label?: string;
  value: string;
  options: readonly PickerOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  error?: string;
  /** Writes a hidden input so the value also submits inside a plain form. */
  name?: string;
  compact?: boolean;
  columns?: 1 | 2 | 3;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const selected = options.find((option) => option.value === value);

  return (
    <div className="flex flex-col gap-1.5">
      {label ? (
        <span id={`${listId}-label`} className="text-muted text-sm font-medium">
          {label}
        </span>
      ) : null}

      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-labelledby={label ? `${listId}-label` : undefined}
        onClick={() => setOpen(true)}
        className={[
          "focus-visible:border-accent flex w-full items-center justify-between gap-2 border text-left font-medium",
          "transition-[transform,border-color,background-color] duration-150 active:scale-[0.99]",
          compact
            ? "min-h-11 rounded-xl px-3 py-2 text-sm"
            : "h-12 rounded-xl px-4 text-[15px]",
          error ? "border-danger" : "border-line bg-surface",
          selected ? "text-ink" : "text-disabled",
        ].join(" ")}
      >
        <span className="min-w-0 flex-1 truncate">{selected?.label ?? placeholder}</span>
        <ChevronDown size={16} className="text-muted shrink-0" aria-hidden />
      </button>

      {name ? <input type="hidden" name={name} value={value} /> : null}

      {error ? (
        <p role="alert" className="text-danger text-xs">
          {error}
        </p>
      ) : null}

      <OptionSheet
        open={open}
        onClose={() => setOpen(false)}
        title={label ?? placeholder}
        options={options}
        value={value}
        columns={columns}
        onSelect={(next) => {
          onChange(next);
          setOpen(false);
        }}
      />
    </div>
  );
}
