import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildAblyTokenRequest, signWsToken, verifyWsToken } from "./token";
import { channelDigest, channelsFor, conversationChannel, userChannel } from "./channels";

describe("Ably token requests", () => {
  it("signs the canonical capability string with sorted keys and operations", () => {
    const apiKey = "testapp.key1:test-secret-value";
    const request = buildAblyTokenRequest({
      apiKey,
      capability: {
        "chatmesh:user:bbb": ["subscribe"],
        "chatmesh:conv:aaa": ["subscribe", "publish"],
      },
      clientId: "user:u1",
      ttlMs: 600_000,
      now: 1_700_000_000_000,
    });
    expect(request.keyName).toBe("testapp.key1");
    expect(request.clientId).toBe("user:u1");
    expect(request.capability).toBe(
      '{"chatmesh:conv:aaa":["publish","subscribe"],"chatmesh:user:bbb":["subscribe"]}',
    );
    const expected = createHmac("sha256", "test-secret-value")
      .update(
        `${request.keyName}\n${request.ttl}\n${request.capability}\n${request.clientId}\n${request.timestamp}\n${request.nonce}\n`,
      )
      .digest("base64");
    expect(request.mac).toBe(expected);
    // The secret never appears in any field.
    expect(JSON.stringify(request)).not.toContain("test-secret-value");
  });

  it("rejects malformed keys", () => {
    expect(() =>
      buildAblyTokenRequest({ apiKey: "no-dot-key", capability: {}, clientId: "u" }),
    ).toThrow("invalid_ably_key");
  });
});

describe("laptop gateway WebSocket tokens", () => {
  const previous = process.env.CHAT_REALTIME_TOKEN_SECRET;
  process.env.CHAT_REALTIME_TOKEN_SECRET = "unit-test-token-secret";

  it("round-trips a signed token and rejects tampering or expiry", () => {
    const token = signWsToken({
      userId: "user-1",
      channels: ["chatmesh:user:abc", "chatmesh:conv:def"],
      ttlSeconds: 60,
      now: 1_700_000_000_000,
    });
    const verified = verifyWsToken(token, 1_700_000_030_000);
    expect(verified?.sub).toBe("user-1");
    expect(verified?.ch).toEqual(["chatmesh:user:abc", "chatmesh:conv:def"]);

    // Expired.
    expect(verifyWsToken(token, 1_700_000_061_000)).toBeNull();
    // Tampered payload.
    const [body, signature] = token.split(".");
    const forgedBody = Buffer.from(
      JSON.stringify({ sub: "attacker", ch: ["*"], exp: 9_999_999_999 }),
    ).toString("base64url");
    expect(verifyWsToken(`${forgedBody}.${signature}`, 1_700_000_030_000)).toBeNull();
    // Tampered signature.
    expect(
      verifyWsToken(`${body}.${"0".repeat(signature!.length)}`, 1_700_000_030_000),
    ).toBeNull();
    expect(verifyWsToken("garbage", 1_700_000_030_000)).toBeNull();
  });

  if (previous !== undefined) {
    process.env.CHAT_REALTIME_TOKEN_SECRET = previous;
  } else {
    delete process.env.CHAT_REALTIME_TOKEN_SECRET;
  }
});

describe("opaque channel names", () => {
  const previous = process.env.CHAT_CHANNEL_SECRET;
  process.env.CHAT_CHANNEL_SECRET = "unit-test-channel-secret";

  it("derive stable, non-reversible names", () => {
    const convId = "3f0e7d1c-1111-4222-8333-444455556666";
    const channel = conversationChannel(convId);
    expect(channel).toMatch(/^chatmesh:conv:[0-9a-f]{32}$/);
    expect(channel).not.toContain(convId);
    expect(conversationChannel(convId)).toBe(channel);
    expect(conversationChannel("another-id")).not.toBe(channel);
    expect(channelDigest("conv:" + convId)).toHaveLength(32);
    expect(userChannel("user-1")).not.toContain("user-1");

    // Task 3: realtime allocation uses one personal notification channel per
    // user; a conversation channel is opt-in only when explicitly required.
    const channels = channelsFor({ userId: "user-1", conversationId: convId });
    expect(channels).toEqual([userChannel("user-1")]);
    expect(channelsFor({ userId: "user-1" })).toEqual([userChannel("user-1")]);
    expect(
      channelsFor({
        userId: "user-1",
        conversationId: convId,
        includeConversation: true,
      }),
    ).toEqual([userChannel("user-1"), conversationChannel(convId)]);
  });

  if (previous !== undefined) {
    process.env.CHAT_CHANNEL_SECRET = previous;
  } else {
    delete process.env.CHAT_CHANNEL_SECRET;
  }
});
