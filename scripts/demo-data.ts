/**
 * Test data used only by `pnpm db:seed:demo`. Every row is flagged
 * `users.is_demo = true`, so `pnpm db:demo:clean` removes all of it without
 * touching a single real account.
 */

export const FIRST_NAMES = [
  "Aarav",
  "Ananya",
  "Vihaan",
  "Ishita",
  "Kabir",
  "Meera",
  "Rohan",
  "Saanvi",
  "Aditya",
  "Diya",
  "Arjun",
  "Kavya",
  "Siddharth",
  "Nandini",
  "Dhruv",
  "Riya",
  "Karan",
  "Tanya",
  "Nikhil",
  "Sneha",
  "Yash",
  "Pooja",
  "Rahul",
  "Aisha",
  "Manav",
  "Shreya",
  "Harsh",
  "Priya",
  "Dev",
  "Neha",
  "Aryan",
  "Trisha",
  "Rohit",
  "Anjali",
  "Sahil",
  "Aditi",
  "Varun",
  "Ira",
  "Samar",
  "Nitya",
] as const;

export const LAST_NAMES = [
  "Sharma",
  "Iyer",
  "Patel",
  "Menon",
  "Reddy",
  "Kapoor",
  "Nair",
  "Gupta",
  "Joshi",
  "Banerjee",
  "Chauhan",
  "Verma",
  "Rao",
  "Shetty",
  "Desai",
  "Ghosh",
] as const;

export const BRANCHES = [
  "Computer Science",
  "Information Technology",
  "Electronics",
  "Mechanical",
  "Civil",
  "Commerce",
  "Economics",
  "Design",
  "Biotech",
  "Architecture",
] as const;

export const BIOS = [
  "Third-year CSE. Will argue about filter coffee for an hour.",
  "Runs on chai, deadlines and one specific Spotify playlist.",
  "Here for friends who can survive a 9am lecture.",
  "Hostel mess critic. Amateur photographer. Professional overthinker.",
  "Looking for someone to split a plate of momos with.",
  "Debate club dropout, still argues with the TV.",
  "Night owl, campus library regular, terrible at chess.",
  "Gym at 6, coding till 2. Balance is a myth.",
  "Can name every campus dog. Ask me.",
  "Here because my friends bet I wouldn't make a profile.",
  "Sings in the shower, performs at every fest.",
  "Trying to be the friend who plans the trips.",
  "Final year, panicking about placements, very calm otherwise.",
  "New in the city. Show me the good food spots.",
] as const;

export const PROMPT_SETS: { question: string; answers: readonly string[] }[] = [
  {
    question: "A class I'd take just for fun",
    answers: [
      "Anything taught by the professor who brings samosas",
      "Film appreciation, purely for the screenings",
      "A cooking elective. I'd finally eat well",
      "Intro to astronomy — I just want to look up",
    ],
  },
  {
    question: "My go-to canteen order",
    answers: [
      "Masala dosa and a cutting chai, every single time",
      "Cold coffee that's 90% sugar",
      "Veg cheese sandwich, extra chutney",
      "Whatever's cheapest on the day before month-end",
    ],
  },
  {
    question: "You'll find me on campus at",
    answers: [
      "The library's third floor, pretending to study",
      "The basketball court, losing gracefully",
      "The back bench of the last lecture of the day",
      "The canteen table that's been 'ours' since first year",
    ],
  },
  {
    question: "Unpopular opinion about college",
    answers: [
      "Attendance should be optional if the slides are online",
      "Group projects are just solo projects with witnesses",
      "8am lectures are a form of hazing",
      "The library is the best place to nap",
    ],
  },
  {
    question: "Best place in my city for ₹100",
    answers: [
      "The chaat stall outside the main gate",
      "Second-hand book lane on Sundays",
      "Filter coffee and two vadas, with change left over",
      "Bus to the beach and back",
    ],
  },
  {
    question: "My 2 AM skill",
    answers: [
      "Debugging code that worked fine at 6pm",
      "Making maggi that tastes like a restaurant dish",
      "Finding a song for every mood",
      "Overthinking a text I never sent",
    ],
  },
] as const;

export const CHAT_LINES = [
  "Okay your prompt answer is actually funny 😭",
  "So which canteen is the actual best one?",
  "I'm free after 5 if you want to grab chai",
  "That's a bold opinion about 8am lectures",
  "Sent you the playlist, judge me gently",
  "Were you at the fest last week?",
  "I also nap in the library, we're the same",
  "Deal. Loser buys momos",
] as const;

/** Deterministic PRNG so re-seeding produces the same demo world. */
export function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(random: () => number, items: readonly T[]): T {
  const value = items[Math.floor(random() * items.length)];
  if (value === undefined) throw new Error("pick from empty list");
  return value;
}

/** ISO date for someone `age` years old today. */
export function dobForAge(age: number, random: () => number): string {
  const now = new Date();
  const year = now.getUTCFullYear() - age;
  const month = 1 + Math.floor(random() * 11);
  const day = 1 + Math.floor(random() * 27);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export const DEMO_PHOTOS = [
  "/demo/p1.jpg",
  "/demo/p2.jpg",
  "/demo/p3.jpg",
  "/demo/p4.jpg",
  "/demo/p5.jpg",
  "/demo/p6.jpg",
  "/demo/p7.jpg",
  "/demo/p8.jpg",
] as const;
