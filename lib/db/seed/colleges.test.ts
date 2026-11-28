import { describe, expect, it } from "vitest";
import { COLLEGES, METROS } from "./colleges";

describe("college seed", () => {
  it("contains exactly 120 colleges", () => {
    expect(COLLEGES).toHaveLength(120);
  });

  it("assigns stable, unique, gap-free ids", () => {
    const ids = COLLEGES.map((c) => c.id);
    expect(new Set(ids).size).toBe(COLLEGES.length);
    expect(ids).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
  });

  it("gives every college a name, city, state and metro bucket", () => {
    for (const college of COLLEGES) {
      expect(college.name.trim().length).toBeGreaterThan(2);
      expect(college.city.trim().length).toBeGreaterThan(1);
      expect(college.state.trim().length).toBeGreaterThan(1);
      expect(college.metro.trim().length).toBeGreaterThan(1);
      expect(college.verified).toBe(true);
    }
  });

  it("has unique names and a usable metro spread", () => {
    const names = COLLEGES.map((c) => c.name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    expect(METROS.length).toBeGreaterThanOrEqual(20);
  });
});
