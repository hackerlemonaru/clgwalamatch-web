/**
 * Anonymous chat vocabulary. Pure data, shared by server and client so the
 * mask a student sees is derived — never stored, never leaked.
 *
 * Identity rules, learned from the apps that do this well: verified students
 * only, a mask instead of a name, a topic to open with, and a one-tap exit.
 */

export const ANON_TOPICS = [
  {
    value: "anything",
    label: "Anything",
    emoji: "✨",
    opener: "Say hi — no names, no photos.",
  },
  {
    value: "exams",
    label: "Exams",
    emoji: "📚",
    opener: "Which deadline is quietly ruining your week?",
  },
  {
    value: "rant",
    label: "Campus rant",
    emoji: "🔥",
    opener: "What's the one thing about campus nobody else gets?",
  },
  {
    value: "music",
    label: "Music",
    emoji: "🎧",
    opener: "One song you've had on repeat this week?",
  },
  {
    value: "latenight",
    label: "Late night",
    emoji: "🌙",
    opener: "It's late. What are you overthinking?",
  },
  {
    value: "study",
    label: "Study buddy",
    emoji: "🖊️",
    opener: "What are you studying for right now?",
  },
] as const;

export type AnonTopic = (typeof ANON_TOPICS)[number]["value"];

export const ANON_TOPIC_VALUES = ANON_TOPICS.map((topic) => topic.value) as [
  AnonTopic,
  ...AnonTopic[],
];

export function anonTopic(value: string) {
  return ANON_TOPICS.find((topic) => topic.value === value) ?? ANON_TOPICS[0];
}

const FIRST = [
  "Midnight",
  "Quiet",
  "Neon",
  "Monsoon",
  "Paper",
  "Cobalt",
  "Velvet",
  "Smoke",
  "Chai",
  "Lunar",
  "Rust",
  "Static",
  "Amber",
  "Glass",
  "Crimson",
  "Wandering",
];

const MASKS = ["🦦", "🦋", "🌙", "🪐", "🫧", "🌿", "🦊", "🕯️"] as const;

const SECOND = [
  "Otter",
  "Lantern",
  "Comet",
  "Moth",
  "Heron",
  "Pebble",
  "Cipher",
  "Maple",
  "Kite",
  "Falcon",
  "Echo",
  "Willow",
  "Sparrow",
  "Anchor",
  "Fox",
  "Pilot",
];

/** FNV-1a. Tiny, stable, and identical on both sides of the wire. */
function hash(input: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    value ^= input.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
}

/**
 * The mask is a function of the thread and the viewer, so both people in the
 * same chat see two different, stable masks. Rotating the thread rotates it.
 */
export function anonIdentity(threadId: string, userId: string) {
  const seed = hash(`${threadId}:${userId}`);
  const name = `${FIRST[seed % FIRST.length]} ${SECOND[(seed >>> 8) % SECOND.length]}`;
  const hue = seed % 360;
  const emoji = MASKS[(seed >>> 16) % MASKS.length] ?? "🎭";
  return { name, hue, emoji };
}
