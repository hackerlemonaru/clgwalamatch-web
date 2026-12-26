import { describe, expect, it, vi } from "vitest";
import { postOutboxMessage } from "./outbox-send";
import type { OutboxItem } from "./store";

function item(overrides: Partial<OutboxItem> = {}): OutboxItem {
  return {
    clientId: "6f1a7e0c-8a1f-4b6a-9d6c-2f5b8c9e1a23",
    conversationId: "7c0a5d1e-3b2f-4c4a-9d8e-1f2a3b4c5d6e",
    payload: { body: "queued message", kind: "text" },
    createdAt: 1_700_000_000_000,
    state: "pending",
    attempts: 0,
    ...overrides,
  };
}

function canonical(overrides: Record<string, unknown> = {}) {
  return {
    id: "8c1b6a7d-2d31-4c2e-9c50-6b1a0f9d2e77",
    matchId: "7c0a5d1e-3b2f-4c4a-9d8e-1f2a3b4c5d6e",
    sender: "user-1",
    clientId: "6f1a7e0c-8a1f-4b6a-9d6c-2f5b8c9e1a23",
    sequence: 12,
    revision: 1,
    body: "queued message",
    kind: "text",
    mediaKey: null,
    mediaMime: null,
    durationMs: null,
    createdAt: "2026-12-25T00:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("postOutboxMessage", () => {
  it("sends the original clientId and idempotencyKey and accepts the canonical ACK", async () => {
    const fetchImpl = vi.fn(async () =>
      json({ ok: true, data: { message: canonical(), duplicate: false } }),
    );
    const queued = item();
    const result = await postOutboxMessage(queued, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message).toMatchObject({
        id: "8c1b6a7d-2d31-4c2e-9c50-6b1a0f9d2e77",
        clientId: queued.clientId,
        sequence: 12,
        body: "queued message",
      });
    }

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/chatmesh/messages");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      matchId: queued.conversationId,
      clientId: queued.clientId,
      idempotencyKey: queued.clientId,
      body: "queued message",
      kind: "text",
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("treats a duplicate canonical ACK as success", async () => {
    const fetchImpl = async () =>
      json({ ok: true, data: { message: canonical(), duplicate: true } });
    const result = await postOutboxMessage(item(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    ["plain text 200", new Response("ok", { status: 200 })],
    ["empty 204", new Response(null, { status: 204 })],
    ["ok true without message", json({ ok: true, data: {} })],
    ["ok false with 200", json({ ok: false, message: "proxy page" })],
    [
      "canonical message without sequence",
      json({ ok: true, data: { message: canonical({ sequence: 0 }) } }),
    ],
  ])(
    "keeps the item retryable when the 2xx response is incomplete (%s)",
    async (_name, response) => {
      const fetchImpl = async () => response;
      const result = await postOutboxMessage(item(), {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(result).toMatchObject({ ok: false, retryable: true });
    },
  );

  it("returns retryable timeout when the request exceeds the deadline", async () => {
    const fetchImpl = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    const result = await postOutboxMessage(item(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 20,
    });
    expect(result).toEqual({ ok: false, retryable: true, error: "timeout" });
  });

  it("returns retryable network errors when fetch rejects", async () => {
    const fetchImpl = async () => {
      throw new TypeError("Failed to fetch");
    };
    const result = await postOutboxMessage(item(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: false, retryable: true, error: "network" });
  });

  it.each([
    [401, "AUTH_REQUIRED"],
    [408, undefined],
    [425, undefined],
    [429, "QUOTA_GUARD"],
    [429, "RETRY_AFTER"],
    [429, "RATE_LIMITED"],
    [500, "UNAVAILABLE"],
    [503, "UNAVAILABLE"],
    [202, "PENDING"],
    [409, "ROUTE_STALE"],
    [409, "RESET_REQUIRED"],
  ])("keeps status %s code %s retryable", async (status, code) => {
    const fetchImpl = async () => json({ ok: false, code, message: "temporary" }, status);
    const result = await postOutboxMessage(item(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: false, retryable: true, error: "temporary" });
  });

  it.each([
    [400, "VALIDATION_ERROR"],
    [403, "AUTH_REVOKED"],
    [403, "SAFETY_BLOCKED"],
    [404, "NOT_FOUND"],
    [409, "CONFLICT"],
  ])(
    "marks explicit domain rejection %s %s as non-retryable with the server message",
    async (status, code) => {
      const fetchImpl = async () =>
        json({ ok: false, code, message: "rejected" }, status);
      const result = await postOutboxMessage(item(), {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(result).toEqual({ ok: false, retryable: false, error: "rejected" });
    },
  );

  it("keeps unrecognized or unparseable failures retryable instead of dropping the message", async () => {
    const html = new Response("<html>not found</html>", {
      status: 404,
      headers: { "content-type": "text/html" },
    });
    const result = await postOutboxMessage(item(), {
      fetchImpl: (async () => html) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: false, retryable: true });
  });
});
