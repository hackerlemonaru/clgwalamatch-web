import { describe, expect, it } from "vitest";
import { findBanned, normalize } from "./banned-words";

describe("normalize", () => {
  it("lowercases, maps leetspeak and strips punctuation", () => {
    expect(normalize("B.S.D.K")).toBe("bsdk");
    expect(normalize("b 5 d k")).toBe("bsdk");
    expect(normalize("chut1ya")).toBe("chutiya");
    expect(normalize("hello, world!")).toBe("helloworld");
  });
});

describe("findBanned", () => {
  it("finds a plain Hinglish slur", () => {
    expect(findBanned("you are a bsdk")).toBe("bsdk");
  });

  it("sees through dots, spaces and leetspeak", () => {
    expect(findBanned("b.s.d.k")).toBe("bsdk");
    expect(findBanned("chut1ya move")).toBe("chutiya");
    expect(findBanned("m@darchod")).toBe("madarchod");
  });

  it("leaves normal gossip alone", () => {
    expect(findBanned("mess rasgulla returned, students seen crying")).toBeNull();
    expect(findBanned("the canteen ran out of chai")).toBeNull();
  });
});
