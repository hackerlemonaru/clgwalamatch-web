/**
 * Age eligibility. The single place that turns a date of birth into an
 * 18+ decision. Server-only: the client never supplies an age.
 */

export const MINIMUM_AGE_YEARS = 18;

/** India's dating/social age floor. Keep in sync with copy, not with trust. */
export type AgeDecision =
  | { ok: true; age: number; dob: string }
  | { ok: false; reason: "INVALID_DATE" | "UNDERAGE" | "IMPLAUSIBLE" };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Whole years elapsed, computed in UTC to avoid timezone drift at midnight. */
export function ageFromDob(dob: Date, now: Date = new Date()): number {
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const monthDelta = now.getUTCMonth() - dob.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && now.getUTCDate() < dob.getUTCDate())) {
    age -= 1;
  }
  return age;
}

/**
 * Parse and vet a self-declared date of birth.
 * Rejects malformed dates, future dates, under-18s, and absurd ages (>100).
 */
export function evaluateDob(input: string, now: Date = new Date()): AgeDecision {
  if (!ISO_DATE.test(input)) return { ok: false, reason: "INVALID_DATE" };

  const dob = new Date(`${input}T00:00:00.000Z`);
  if (Number.isNaN(dob.getTime())) return { ok: false, reason: "INVALID_DATE" };
  // Reject roll-overs like 2024-02-31, which Date silently normalises.
  if (dob.toISOString().slice(0, 10) !== input) {
    return { ok: false, reason: "INVALID_DATE" };
  }
  if (dob.getTime() > now.getTime()) return { ok: false, reason: "INVALID_DATE" };

  const age = ageFromDob(dob, now);
  if (age < MINIMUM_AGE_YEARS) return { ok: false, reason: "UNDERAGE" };
  if (age > 100) return { ok: false, reason: "IMPLAUSIBLE" };

  return { ok: true, age, dob: input };
}
