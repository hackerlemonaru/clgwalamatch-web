import { describe, expect, it } from "vitest";
import { ageFromDob, evaluateDob } from "./age";

const NOW = new Date("2026-11-28T10:00:00.000Z");

describe("ageFromDob", () => {
  it("counts whole years", () => {
    expect(ageFromDob(new Date("2000-11-28T00:00:00.000Z"), NOW)).toBe(26);
  });

  it("does not count a birthday that has not happened yet", () => {
    expect(ageFromDob(new Date("2000-11-29T00:00:00.000Z"), NOW)).toBe(25);
  });

  it("handles leap-day birthdays", () => {
    expect(ageFromDob(new Date("2004-02-29T00:00:00.000Z"), NOW)).toBe(22);
  });
});

describe("evaluateDob", () => {
  it("accepts an adult", () => {
    expect(evaluateDob("2004-05-01", NOW)).toEqual({
      ok: true,
      age: 22,
      dob: "2004-05-01",
    });
  });

  it("accepts someone who turned 18 today", () => {
    const result = evaluateDob("2008-11-28", NOW);
    expect(result.ok).toBe(true);
  });

  it("rejects someone one day short of 18", () => {
    expect(evaluateDob("2008-11-29", NOW)).toEqual({
      ok: false,
      reason: "UNDERAGE",
    });
  });

  it("rejects under-18s", () => {
    const result = evaluateDob("2012-01-01", NOW);
    expect(result).toEqual({ ok: false, reason: "UNDERAGE" });
  });

  it("rejects malformed and impossible dates", () => {
    for (const input of ["", "01-01-2000", "2000-1-1", "not-a-date", "2024-02-31"]) {
      expect(evaluateDob(input, NOW)).toEqual({ ok: false, reason: "INVALID_DATE" });
    }
  });

  it("rejects future dates", () => {
    expect(evaluateDob("2030-01-01", NOW)).toEqual({ ok: false, reason: "INVALID_DATE" });
  });

  it("rejects implausible ages", () => {
    expect(evaluateDob("1900-01-01", NOW)).toEqual({ ok: false, reason: "IMPLAUSIBLE" });
  });
});
