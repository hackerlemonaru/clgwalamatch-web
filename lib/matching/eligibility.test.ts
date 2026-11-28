import { describe, expect, it } from "vitest";
import {
  compareCandidates,
  decodeCursor,
  encodeCursor,
  isEligible,
  pageAfter,
  profileCompleteness,
  rankEligible,
  rankScore,
  rejectionReason,
  type CandidateContext,
  type ViewerContext,
} from "./eligibility";

const viewer: ViewerContext = {
  userId: "viewer",
  collegeId: 12,
  metro: "Bengaluru",
  ageMin: 18,
  ageMax: 24,
  intent: "dating",
};

function candidate(overrides: Partial<CandidateContext> = {}): CandidateContext {
  return {
    userId: "candidate",
    collegeId: 12,
    metro: "Bengaluru",
    age: 20,
    reviewedPhotoCount: 1,
    profileScore: 0.8,
    lookingFor: "dating",
    blocked: false,
    liked: false,
    passed: false,
    matched: false,
    deleted: false,
    ...overrides,
  };
}

describe("rejectionReason", () => {
  it("accepts a normal same-college candidate", () => {
    expect(rejectionReason(viewer, candidate())).toBeNull();
  });

  it("accepts a same-metro candidate from another college", () => {
    expect(rejectionReason(viewer, candidate({ collegeId: 99 }))).toBeNull();
  });

  it("rejects self", () => {
    expect(rejectionReason(viewer, candidate({ userId: "viewer" }))).toBe("SELF");
  });

  it("rejects deleted accounts", () => {
    expect(rejectionReason(viewer, candidate({ deleted: true }))).toBe("DELETED");
  });

  it("rejects under-18 candidates", () => {
    expect(rejectionReason(viewer, candidate({ age: 17 }))).toBe("UNDERAGE");
  });

  it("requires one reviewed photo", () => {
    expect(rejectionReason(viewer, candidate({ reviewedPhotoCount: 0 }))).toBe(
      "NO_REVIEWED_PHOTO",
    );
  });

  it("rejects blocked pairs in either direction", () => {
    expect(rejectionReason(viewer, candidate({ blocked: true }))).toBe("BLOCKED");
  });

  it("rejects anyone already liked, passed or matched", () => {
    expect(rejectionReason(viewer, candidate({ liked: true }))).toBe("ALREADY_LIKED");
    expect(rejectionReason(viewer, candidate({ passed: true }))).toBe("ALREADY_PASSED");
    expect(rejectionReason(viewer, candidate({ matched: true }))).toBe("ALREADY_MATCHED");
  });

  it("honours the viewer's age range and never widens it", () => {
    expect(rejectionReason(viewer, candidate({ age: 25 }))).toBe("OUTSIDE_AGE_RANGE");
    expect(rejectionReason(viewer, candidate({ age: 30 }))).toBe("OUTSIDE_AGE_RANGE");
  });

  it("rejects candidates outside both college and metro", () => {
    expect(rejectionReason(viewer, candidate({ collegeId: 77, metro: "Pune" }))).toBe(
      "OUTSIDE_COLLEGE_AND_METRO",
    );
  });
});

describe("ranking", () => {
  it("weights same college above same metro above neither", () => {
    const campus = rankScore(viewer, candidate());
    const metro = rankScore(viewer, candidate({ collegeId: 99 }));
    expect(campus).toBeGreaterThan(metro);
  });

  it("breaks ties deterministically by user id", () => {
    const a = candidate({ userId: "aaa" });
    const b = candidate({ userId: "bbb" });
    expect(compareCandidates(viewer, a, b)).toBeLessThan(0);
    expect(compareCandidates(viewer, b, a)).toBeGreaterThan(0);
    expect(compareCandidates(viewer, a, a)).toBe(0);
  });

  it("is a stable sort across repeated runs", () => {
    const pool = [
      candidate({ userId: "c1", collegeId: 99, profileScore: 0.9 }),
      candidate({ userId: "c2", profileScore: 0.2 }),
      candidate({ userId: "c3", profileScore: 0.9 }),
      candidate({ userId: "c4", profileScore: 1 }),
    ];
    const first = rankEligible(viewer, pool).map((c) => c.userId);
    const second = rankEligible(viewer, [...pool].reverse()).map((c) => c.userId);
    expect(first).toEqual(second);
  });

  it("filters before ranking", () => {
    const ranked = rankEligible(viewer, [
      candidate({ userId: "blocked", blocked: true }),
      candidate({ userId: "ok" }),
    ]);
    expect(ranked.map((c) => c.userId)).toEqual(["ok"]);
  });

  it("isEligible agrees with rejectionReason", () => {
    expect(isEligible(viewer, candidate())).toBe(true);
    expect(isEligible(viewer, candidate({ blocked: true }))).toBe(false);
  });
});

describe("cursor", () => {
  it("round-trips", () => {
    const cursor = { score: 3.5, userId: "abc-123" };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it("returns null for junk instead of throwing", () => {
    for (const raw of [null, undefined, "", "not-base64!!", "Zm9v"]) {
      expect(decodeCursor(raw)).toBeNull();
    }
  });

  it("pages strictly after the cursor", () => {
    const items = [
      { score: 4, userId: "a" },
      { score: 3, userId: "b" },
      { score: 3, userId: "c" },
      { score: 2, userId: "d" },
    ];
    expect(pageAfter(items, { score: 3, userId: "b" }).map((i) => i.userId)).toEqual([
      "c",
      "d",
    ]);
    expect(pageAfter(items, null)).toHaveLength(4);
  });
});

describe("profileCompleteness", () => {
  it("is 0 when empty and 1 when complete", () => {
    expect(
      profileCompleteness({
        hasPhoto: false,
        hasBio: false,
        promptCount: 0,
        hasYear: false,
        hasBranch: false,
        hasCollege: false,
      }),
    ).toBe(0);

    expect(
      profileCompleteness({
        hasPhoto: true,
        hasBio: true,
        promptCount: 3,
        hasYear: true,
        hasBranch: true,
        hasCollege: true,
      }),
    ).toBe(1);
  });
});
