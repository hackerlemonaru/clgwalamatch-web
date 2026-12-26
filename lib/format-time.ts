/**
 * Deterministic timestamp formatting shared by server and browser renders.
 *
 * The app's UI language is en-IN and its users are in India. Pinning the
 * timezone prevents SSR (UTC on servers) and hydration (browser local time)
 * from rendering different text for the same instant, which caused React #418
 * hydration mismatches. Relative labels take an explicit client "now"; before
 * mount they fall back to a stable absolute date.
 */
export const APP_TIME_ZONE = "Asia/Kolkata";

const DAY_FORMAT = new Intl.DateTimeFormat("en-IN", {
  timeZone: APP_TIME_ZONE,
  weekday: "short",
  day: "numeric",
  month: "short",
});

const WEEKDAY_DATE_FORMAT = new Intl.DateTimeFormat("en-IN", {
  timeZone: APP_TIME_ZONE,
  weekday: "short",
  day: "numeric",
  month: "short",
});

const SHORT_DATE_FORMAT = new Intl.DateTimeFormat("en-IN", {
  timeZone: APP_TIME_ZONE,
  day: "numeric",
  month: "short",
});

const CLOCK_FORMAT = new Intl.DateTimeFormat("en-IN", {
  timeZone: APP_TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
});

const DAY_KEY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: APP_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function dayKey(iso: string): string {
  return DAY_KEY_FORMAT.format(new Date(iso));
}

export function formatDay(iso: string): string {
  return DAY_FORMAT.format(new Date(iso));
}

export function formatWeekdayDate(iso: string): string {
  return WEEKDAY_DATE_FORMAT.format(new Date(iso));
}

export function formatClock(iso: string): string {
  return CLOCK_FORMAT.format(new Date(iso));
}

export function formatDayLabel(iso: string, nowMs: number | null): string {
  if (nowMs === null) return formatDay(iso);
  const day = dayKey(iso);
  if (day === dayKey(new Date(nowMs).toISOString())) return "Today";
  if (day === dayKey(new Date(nowMs - 86_400_000).toISOString())) {
    return "Yesterday";
  }
  return formatDay(iso);
}

export function relativeStamp(iso: string | null, nowMs: number | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (nowMs === null) return SHORT_DATE_FORMAT.format(date);
  const minutes = Math.round((nowMs - date.getTime()) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return SHORT_DATE_FORMAT.format(date);
}
