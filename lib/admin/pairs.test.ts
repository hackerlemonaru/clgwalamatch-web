import { describe, expect, it } from "vitest";
import { pairCombinations } from "./pairs";

describe("pairCombinations", () => {
  it("creates one ordered pair for two people", () => {
    expect(pairCombinations(["b", "a"])).toEqual([{ userA: "a", userB: "b" }]);
  });

  it("creates every pair once, even with duplicate input", () => {
    const pairs = pairCombinations(["c", "a", "b", "a", "c"]);
    expect(pairs).toHaveLength(3);
    expect(pairs).toEqual([
      { userA: "a", userB: "b" },
      { userA: "a", userB: "c" },
      { userA: "b", userB: "c" },
    ]);
    expect(new Set(pairs.map((pair) => `${pair.userA}|${pair.userB}`)).size).toBe(3);
  });

  it("always orders userA before userB, matching the table check", () => {
    for (const pair of pairCombinations(["z", "m", "a"])) {
      expect(pair.userA < pair.userB).toBe(true);
    }
  });

  it("returns nothing for fewer than two people", () => {
    expect(pairCombinations([])).toEqual([]);
    expect(pairCombinations(["only"])).toEqual([]);
  });
});
