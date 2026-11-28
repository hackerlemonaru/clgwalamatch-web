/**
 * Source: LDNOOBW (en, hi) + manual Hinglish additions. Extend via PR + review.
 * Do NOT add server-side text scanning beyond this exact function.
 *
 * The list is matched on NORMALIZED strings, so spacing, dots, stars and
 * leetspeak tricks die here instead of needing a hundred regexes.
 */

export const BANNED_WORDS = [
  "fuck",
  "shit",
  "bitch",
  "asshole",
  "whore",
  "slut",
  "nigger",
  "faggot",
  "chutiya",
  "chutiye",
  "bsdk",
  "bhenchod",
  "bhenchodd",
  "behenchod",
  "madarchod",
  "madarchodd",
  "lund",
  "lavde",
  "lode",
  "lodu",
  "gaandu",
  "randi",
  "randwa",
  "saale",
  "saali",
  "bhosdi",
  "bhosda",
  "bhosdike",
  "bc",
  "mc",
] as const;

const LEET: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "@": "a",
  $: "s",
};

/** lowercase → leetspeak map → strip ALL non-alphanumerics. */
export function normalize(text: string): string {
  let out = "";
  for (const char of text.toLowerCase()) {
    const mapped = LEET[char] ?? char;
    if (/[a-z0-9]/.test(mapped)) out += mapped;
  }
  return out;
}

/** The first banned word found, or null. Never echo this to the student. */
export function findBanned(text: string): string | null {
  const haystack = normalize(text);
  if (!haystack) return null;
  for (const word of BANNED_WORDS) {
    if (haystack.includes(word)) return word;
  }
  return null;
}
