import { describe, expect, it } from "vitest";
import { canonicalJson, payloadHash } from "@/lib/chatmesh/contracts";
import { parseMediaKey } from "@/lib/media/access";

describe("chatmesh contracts", () => {
  it("canonical JSON is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: { y: 2, x: [3, { k: 1, j: 2 }] } })).toBe(
      canonicalJson({ a: { x: [3, { j: 2, k: 1 }], y: 2 }, b: 1 }),
    );
    expect(payloadHash({ a: 1, b: 2 })).toBe(payloadHash({ b: 2, a: 1 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
    expect(payloadHash({ a: 1, b: undefined })).toBe(payloadHash({ a: 1 }));
  });

  it("accepts every allowed media class, including avatars", () => {
    expect(parseMediaKey("avatars/user-1/abc-123.jpg")).toEqual({
      kind: "avatars",
      ownerId: "user-1",
    });
    expect(parseMediaKey("chat/user_1/abc.webm")).toEqual({
      kind: "chat",
      ownerId: "user_1",
    });
    expect(parseMediaKey("photos/u/abc.png")?.kind).toBe("photos");
    expect(parseMediaKey("banners/u/abc.avif")?.kind).toBe("banners");
    expect(parseMediaKey("event-banners/u/abc.webp")?.kind).toBe("event-banners");
  });

  it("rejects traversal, scripts and unknown classes", () => {
    expect(parseMediaKey("../secrets/a.jpg")).toBeNull();
    expect(parseMediaKey("photos/u/../../x.jpg")).toBeNull();
    expect(parseMediaKey("photos/u/x.svg")).toBeNull();
    expect(parseMediaKey("photos/u/x.html")).toBeNull();
    expect(parseMediaKey("other/u/x.jpg")).toBeNull();
    expect(parseMediaKey("photos/u/x.jpg?x=1")).toBeNull();
  });
});
