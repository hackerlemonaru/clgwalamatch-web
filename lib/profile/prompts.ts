/**
 * The prompt bank. Same questions the onboarding wizard offers, exported so
 * the profile editor can change them later without a second list drifting.
 */
export const PROMPT_QUESTIONS = [
  "My 2 AM skill",
  "The fastest way to my heart",
  "A hill I will die on",
  "My most controversial campus take",
  "Best thing about my branch",
  "What I'd do with a free Sunday",
  "The last thing I googled",
  "My go-to canteen order",
  "A class I'd take for no credit",
  "Green flag I look for",
  "My group project role",
  "Two truths and a lie",
] as const;

export type ProfilePromptValue = { question: string; answer: string };
