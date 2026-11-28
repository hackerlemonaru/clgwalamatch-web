/**
 * Event vocabulary shared by the server and the client. Pure data, no imports,
 * so the picker on /events/new and the card on /events render identically.
 */

export const EVENT_KINDS = [
  {
    value: "hackathon",
    label: "Hackathon",
    emoji: "⚡",
    gradient: "from-[#FF4D6D] via-[#FF7A5C] to-[#FFB86B]",
    blurb: "Build something in 36 hours",
  },
  {
    value: "meetup",
    label: "Meetup",
    emoji: "☕",
    gradient: "from-[#4F7CFF] via-[#6C63FF] to-[#9B7BFF]",
    blurb: "Coffee, campus, no agenda",
  },
  {
    value: "workshop",
    label: "Workshop",
    emoji: "🛠️",
    gradient: "from-[#12B886] via-[#20C997] to-[#63E6BE]",
    blurb: "Learn a thing, together",
  },
  {
    value: "sports",
    label: "Sports",
    emoji: "🏸",
    gradient: "from-[#F76707] via-[#F59F00] to-[#FFD43B]",
    blurb: "Need one more player",
  },
  {
    value: "culture",
    label: "Culture",
    emoji: "🎭",
    gradient: "from-[#AE3EC9] via-[#C2255C] to-[#F06595]",
    blurb: "Fests, open mics, auditions",
  },
  {
    value: "party",
    label: "Party",
    emoji: "🎧",
    gradient: "from-[#7048E8] via-[#5F3DC4] to-[#364FC7]",
    blurb: "The good kind of loud",
  },
  {
    value: "study",
    label: "Study",
    emoji: "📚",
    gradient: "from-[#0B7285] via-[#1098AD] to-[#22B8CF]",
    blurb: "Silent room, shared deadline",
  },
] as const;

export type EventKind = (typeof EVENT_KINDS)[number]["value"];

export const EVENT_KIND_VALUES = EVENT_KINDS.map((kind) => kind.value) as [
  EventKind,
  ...EventKind[],
];

export function eventKind(value: string) {
  return EVENT_KINDS.find((kind) => kind.value === value) ?? EVENT_KINDS[1];
}

export const LOOKING_FOR = [
  { value: "anyone", label: "Anyone welcome" },
  { value: "team", label: "Looking for teammates" },
  { value: "members", label: "Looking for members" },
] as const;

export type LookingFor = (typeof LOOKING_FOR)[number]["value"];

export const LOOKING_FOR_VALUES = LOOKING_FOR.map((item) => item.value) as [
  LookingFor,
  ...LookingFor[],
];

export function lookingForLabel(value: string): string {
  return LOOKING_FOR.find((item) => item.value === value)?.label ?? "Anyone welcome";
}

const DATE = new Intl.DateTimeFormat("en-IN", {
  weekday: "short",
  day: "numeric",
  month: "short",
});
const TIME = new Intl.DateTimeFormat("en-IN", {
  hour: "numeric",
  minute: "2-digit",
});

export function eventDate(startsAt: Date, endsAt?: Date | null): string {
  const day = DATE.format(startsAt);
  const start = TIME.format(startsAt);
  if (!endsAt) return `${day} · ${start}`;
  const sameDay = startsAt.toDateString() === endsAt.toDateString();
  return sameDay
    ? `${day} · ${start} – ${TIME.format(endsAt)}`
    : `${day} ${start} → ${DATE.format(endsAt)}`;
}

/** "Today", "Tomorrow", "in 3 days" — the line students actually read. */
export function eventWhen(startsAt: Date, now = new Date()): string {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfEvent = new Date(
    startsAt.getFullYear(),
    startsAt.getMonth(),
    startsAt.getDate(),
  );
  const days = Math.round(
    (startOfEvent.getTime() - startOfToday.getTime()) / (24 * 60 * 60 * 1000),
  );

  if (days === 0) return `Today, ${TIME.format(startsAt)}`;
  if (days === 1) return `Tomorrow, ${TIME.format(startsAt)}`;
  if (days > 1 && days < 7) return `${DATE.format(startsAt)} · ${TIME.format(startsAt)}`;
  if (days < 0) return `Ended ${DATE.format(startsAt)}`;
  return `${DATE.format(startsAt)} · ${TIME.format(startsAt)}`;
}

export function seatsLabel(capacity: number | null, going: number): string {
  if (!capacity) return `${going} going`;
  const left = Math.max(0, capacity - going);
  if (left === 0) return "Full";
  return `${left} ${left === 1 ? "seat" : "seats"} left`;
}
