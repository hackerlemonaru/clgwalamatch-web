import { describe, expect, it } from "vitest";
import {
  ReplayWindow,
  canonicalJson,
  createEnvelope,
  validateTaskOffer,
  validateWorkloadPayload,
  verifyEnvelope,
} from "./protocol.mjs";

const SECRET = "test-pairing-token-0123456789abcdef";

describe("ComputeMesh protocol v1", () => {
  it("canonicalizes objects and numbers deterministically", () => {
    expect(canonicalJson({ b: 1, a: [true, null, { z: 2.5, y: "x" }] })).toBe(
      '{"a":[true,null,{"y":"x","z":2.5}],"b":1}',
    );
    expect(canonicalJson({ f: 31.0, s: 3.1 })).toBe('{"f":31,"s":3.1}');
  });

  it("authenticates and encrypts envelopes; tampering or replay fails", () => {
    const created = createEnvelope({
      type: "heartbeat",
      nodeId: "poco-m6-5g-01",
      payload: { status: "active", seenAt: 123 },
      secret: SECRET,
      now: 1_700_000_000_000,
    });
    expect(created.enc).not.toContain("active");
    const window = new ReplayWindow();
    const ok = verifyEnvelope(created, SECRET, {
      now: 1_700_000_000_000 + 1000,
      replayWindow: window,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.payload).toEqual({ status: "active", seenAt: 123 });
    const replay = verifyEnvelope(created, SECRET, {
      now: 1_700_000_000_000 + 2000,
      replayWindow: window,
    });
    expect(replay).toMatchObject({ ok: false, reason: "replay_detected" });
    const tampered = { ...created, type: "task_result" };
    expect(verifyEnvelope(tampered, SECRET, { now: 1_700_000_000_000 })).toMatchObject({
      ok: false,
      reason: "bad_hmac",
    });
    expect(
      verifyEnvelope(created, "wrong-token-0123456789abcdef", { now: 1_700_000_000_000 }),
    ).toMatchObject({
      ok: false,
    });
    expect(
      verifyEnvelope(created, SECRET, { now: 1_700_000_000_000 + 999_999 }),
    ).toMatchObject({
      ok: false,
      reason: "timestamp_out_of_window",
    });
  });

  it("rejects shell/credential keys, oversized payloads and content hints", () => {
    expect(
      validateWorkloadPayload("backup-checksum", { dataBase64: "aGVsbG8=" }).ok,
    ).toBe(true);
    expect(validateWorkloadPayload("backup-checksum", { cmd: "id" })).toMatchObject({
      ok: false,
      error: "forbidden_key:cmd",
    });
    expect(
      validateWorkloadPayload("backup-checksum", { nested: { databaseUrl: "x" } }),
    ).toMatchObject({
      ok: false,
      error: "forbidden_key:databaseUrl",
    });
    expect(
      validateWorkloadPayload("realtime-hint", {
        hint: { kind: "sync", body: "secret" },
      }),
    ).toMatchObject({
      ok: false,
      error: "hint_must_be_content_free",
    });
    expect(
      validateWorkloadPayload("backup-checksum", {
        dataBase64: "x".repeat(3 * 1024 * 1024),
      }),
    ).toMatchObject({
      ok: false,
      error: "payload_too_large",
    });
    expect(validateTaskOffer({ taskId: "t1" })).toMatchObject({ ok: false });
  });
});
