import type { ReactNode } from "react";

export function Panel({
  title,
  action,
  children,
  className = "",
}: {
  title?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`rounded-2xl border border-[var(--color-line)] bg-[var(--color-surface)] p-4 ${className}`}
    >
      {title || action ? (
        <div className="mb-3 flex items-center justify-between gap-3">
          {title ? (
            <h2 className="text-[11px] font-extrabold tracking-[0.16em] uppercase">
              {title}
            </h2>
          ) : null}
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function Stat({
  label,
  value,
  note,
}: {
  label: string;
  value: string | number;
  note?: string;
}) {
  return (
    <div className="rounded-2xl border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
      <p className="text-[10px] font-bold tracking-[0.14em] text-[var(--color-muted)] uppercase">
        {label}
      </p>
      <p className="mt-1.5 text-[26px] leading-none font-extrabold tabular-nums">
        {value}
      </p>
      {note ? <p className="mt-1 text-[11px] text-[var(--color-muted)]">{note}</p> : null}
    </div>
  );
}

/** Tiny inline bar chart — no chart dependency in the bundle. */
export function Bars({
  data,
  height = 48,
}: {
  data: { label: string; value: number }[];
  height?: number;
}) {
  const max = Math.max(1, ...data.map((point) => point.value));
  return (
    <div className="flex items-end gap-1" style={{ height }} aria-hidden>
      {data.map((point) => (
        <div key={point.label} className="flex flex-1 flex-col items-center gap-1">
          <div
            className="w-full rounded-sm bg-[var(--color-accent)]/70"
            style={{ height: Math.max(2, (point.value / max) * height) }}
            title={`${point.label}: ${point.value}`}
          />
        </div>
      ))}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-xl border border-dashed border-[var(--color-line)] px-4 py-8 text-center text-[12px] text-[var(--color-muted)]">
      {children}
    </p>
  );
}

export function formatDate(value: Date | string | null): string {
  if (!value) return "—";
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}
