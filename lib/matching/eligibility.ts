/**
 * Pure discovery math. No database, no clock, no randomness that isn't seeded:
 * everything here is unit-tested so the eligibility rules cannot drift.
 */

export type DiscoveryIntent = "dating" | "friends" | "see-where-it-goes";

export const DISCOVERY_INTENTS: DiscoveryIntent[] = [
  "dating",
  "friends",
  "see-where-it-goes",
];

export type ViewerContext = {
  userId: string;
  collegeId: number | null;
  metro: string | null;
  /** Inclusive preferred age range, defaults applied at signup. */
  ageMin: number;
  ageMax: number;
  intent: DiscoveryIntent;
};

export type CandidateContext = {
  userId: string;
  collegeId: number | null;
  metro: string | null;
  age: number;
  reviewedPhotoCount: number;
  profileScore: number;
  lookingFor: DiscoveryIntent | null;
  /** True when either direction has a block. */
  blocked: boolean;
  /** Either direction already liked. */
  liked: boolean;
  /** Either direction already passed. */
  passed: boolean;
  matched: boolean;
  deleted: boolean;
};

export const MIN_AGE = 18;
export const MAX_AGE = 100;

export type RejectionReason =
  | "SELF"
  | "DELETED"
  | "UNDERAGE"
  | "NO_REVIEWED_PHOTO"
  | "BLOCKED"
  | "ALREADY_LIKED"
  | "ALREADY_PASSED"
  | "ALREADY_MATCHED"
  | "OUTSIDE_AGE_RANGE"
  | "OUTSIDE_COLLEGE_AND_METRO";

/**
 * Hard filters, in the order they are cheapest to explain to a user.
 * Returns null when the candidate is eligible.
 */
export function rejectionReason(
  viewer: ViewerContext,
  candidate: CandidateContext,
): RejectionReason | null {
  if (candidate.userId === viewer.userId) return "SELF";
  if (candidate.deleted) return "DELETED";
  if (candidate.age < MIN_AGE) return "UNDERAGE";
  if (candidate.reviewedPhotoCount < 1) return "NO_REVIEWED_PHOTO";
  if (candidate.blocked) return "BLOCKED";
  if (candidate.matched) return "ALREADY_MATCHED";
  if (candidate.liked) return "ALREADY_LIKED";
  if (candidate.passed) return "ALREADY_PASSED";

  // Filters below are the user's own choices. We never quietly widen them.
  if (candidate.age < viewer.ageMin || candidate.age > viewer.ageMax) {
    return "OUTSIDE_AGE_RANGE";
  }

  const sameCollege =
    viewer.collegeId !== null && candidate.collegeId === viewer.collegeId;
  const sameMetro = viewer.metro !== null && candidate.metro === viewer.metro;
  if (!sameCollege && !sameMetro) return "OUTSIDE_COLLEGE_AND_METRO";

  return null;
}

export function isEligible(viewer: ViewerContext, candidate: CandidateContext): boolean {
  return rejectionReason(viewer, candidate) === null;
}

/**
 * Ranking: same college first, then same metro, then the more complete profile.
 * Deterministic tiebreak on user id so pagination is stable.
 */
export function rankScore(viewer: ViewerContext, candidate: CandidateContext): number {
  const sameCollege =
    viewer.collegeId !== null && candidate.collegeId === viewer.collegeId;
  const sameMetro = viewer.metro !== null && candidate.metro === viewer.metro;

  const campus = sameCollege ? 3 : sameMetro ? 2 : 0;
  const intent = candidate.lookingFor === viewer.intent ? 1 : 0;
  const completeness = Math.max(0, Math.min(1, candidate.profileScore));

  return campus + intent * 0.5 + completeness;
}

export function compareCandidates(
  viewer: ViewerContext,
  a: CandidateContext,
  b: CandidateContext,
): number {
  const delta = rankScore(viewer, b) - rankScore(viewer, a);
  if (delta !== 0) return delta;
  return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
}

/** Eligible candidates, ranked, with the same tiebreak used by the SQL layer. */
export function rankEligible(
  viewer: ViewerContext,
  candidates: CandidateContext[],
): CandidateContext[] {
  return candidates
    .filter((candidate) => isEligible(viewer, candidate))
    .sort((a, b) => compareCandidates(viewer, a, b));
}

// --- Cursor -----------------------------------------------------------------

export type Cursor = { score: number; userId: string };

/** Opaque to the client; stable because the ordering is deterministic. */
export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.score.toFixed(3)}|${cursor.userId}`, "utf8").toString(
    "base64url",
  );
}

export function decodeCursor(raw: string | null | undefined): Cursor | null {
  if (!raw) return null;
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const separator = decoded.lastIndexOf("|");
    if (separator <= 0) return null;
    const score = Number(decoded.slice(0, separator));
    const userId = decoded.slice(separator + 1);
    if (!Number.isFinite(score) || userId.length === 0) return null;
    return { score, userId };
  } catch {
    return null;
  }
}

/** Missing/mangled cursor means "start from the top", never an error page. */
export function pageAfter<T extends Cursor>(items: T[], cursor: Cursor | null): T[] {
  if (!cursor) return items;
  return items.filter(
    (item) =>
      item.score < cursor.score ||
      (item.score === cursor.score && item.userId > cursor.userId),
  );
}

// --- Profile completeness ---------------------------------------------------

/** 0..1. Drives both ranking and the "finish your profile" nudge. */
export function profileCompleteness(input: {
  hasPhoto: boolean;
  hasBio: boolean;
  promptCount: number;
  hasYear: boolean;
  hasBranch: boolean;
  hasCollege: boolean;
}): number {
  const checks = [
    input.hasPhoto,
    input.hasBio,
    input.promptCount >= 3,
    input.hasYear,
    input.hasBranch,
    input.hasCollege,
  ];
  return checks.filter(Boolean).length / checks.length;
}
