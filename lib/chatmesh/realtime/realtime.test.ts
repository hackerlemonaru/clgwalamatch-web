import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) {
  process.env.DATABASE_URL = TEST_DB;
}

process.env.CHAT_CHANNEL_SECRET ??= "dispatch-test-channel-secret";
process.env.CHAT_REALTIME_TOKEN_SECRET ??= "dispatch-test-token-secret";
process.env.TEST_ABLY_KEY = "testapp.key1:dispatch-test-secret";
process.env.CHAT_SUPABASE_URL ??= "https://example.supabase.co";
process.env.CHAT_SUPABASE_ANON_KEY ??= "publishable-test-key";
process.env.CHAT_SUPABASE_JWT_SECRET ??= "supabase-test-jwt-secret";

import { getDb } from "@/lib/db";
import { matches, outboxEvents, providerNodes, users } from "@/lib/db/schema";
import { appendMessage, ensureConversation } from "@/lib/chatmesh/core/chat";
import {
  buildRealtimeClientConfig,
  isConversationMember,
  resetRealtimeConfigCache,
} from "@/lib/chatmesh/realtime/select";
import { dispatchOutbox } from "@/lib/chatmesh/realtime/dispatch";
import { conversationChannel, userChannel } from "@/lib/chatmesh/realtime/channels";
import type { HintPublisher } from "@/lib/chatmesh/realtime/adapters";
import {
  recordQuotaSample,
  registerNode,
  transitionNode,
  verifyNode,
} from "@/lib/chatmesh/registry";

const createdUsers: string[] = [];
const createdMatches: string[] = [];
const createdNodes: string[] = [];

async function makeUser(label: string) {
  const id = `rt-${label}-${crypto.randomUUID()}`;
  await getDb()
    .insert(users)
    .values({
      id,
      name: `RT ${label}`,
      email: `${id}@test.invalid`,
      ageVerifiedAt: new Date(),
    });
  createdUsers.push(id);
  return id;
}

async function makeConversation() {
  const a = await makeUser("a");
  const b = await makeUser("b");
  const [u, v] = a < b ? [a, b] : [b, a];
  const [match] = await getDb()
    .insert(matches)
    .values({ userA: u, userB: v })
    .returning({ id: matches.id });
  if (!match) throw new Error("match insert failed");
  createdMatches.push(match.id);
  await getDb().transaction((tx) =>
    ensureConversation(tx, { matchId: match.id, userA: u, userB: v }),
  );
  return { a, b, matchId: match.id };
}

async function addNode(input: {
  kind: string;
  name: string;
  priority: number;
  secretRef?: string;
  config?: Record<string, unknown>;
  endpoint?: string | null;
}) {
  const db = getDb();
  let node = await registerNode(
    db,
    {
      kind: input.kind,
      name: `${input.name}-${crypto.randomUUID()}`,
      roles: ["realtime"],
      priority: input.priority,
      quotaScope: `test:${input.name}`,
      secretRef: input.secretRef ?? null,
      config: input.config ?? {},
      endpoint: input.endpoint ?? null,
      ownerApproved: true,
    },
    "owner@example.com",
    "realtime test",
  );
  createdNodes.push(node.id);
  for (const to of ["verifying", "healthy"] as const) {
    if (to === "healthy") {
      const verified = await verifyNode(db, {
        id: node.id,
        actor: "owner@example.com",
        checks: ["test"],
      });
      if (!verified.ok) throw new Error("verify failed");
      node = verified.node;
    }
    const moved = await transitionNode(db, {
      id: node.id,
      to,
      expectedVersion: node.version,
      actor: "owner@example.com",
      reason: "test",
    });
    if (!moved.ok) throw new Error("transition failed");
    node = moved.node;
  }
  return node;
}

class MockPublisher implements HintPublisher {
  name: string;
  sent: { channel: string; event: string; payload: unknown }[] = [];
  fail = false;
  constructor(name = "mock") {
    this.name = name;
  }
  async publish(channel: string, event: string, payload: unknown) {
    if (this.fail) throw new Error("mock_failure");
    this.sent.push({ channel, event, payload });
  }
}

describe.skipIf(!hasDb)("realtime dispatch + dynamic selection (local Postgres)", () => {
  beforeEach(async () => {
    resetRealtimeConfigCache();
    // Other suites may leave pending outbox rows in the shared test DB; the
    // dispatcher claims oldest-first, so clear them before each test here.
    await getDb()
      .update(outboxEvents)
      .set({ status: "published", publishedAt: new Date() })
      .where(inArray(outboxEvents.status, ["pending", "leased"]));
  });

  afterAll(async () => {
    if (createdMatches.length > 0) {
      await getDb().delete(matches).where(inArray(matches.id, createdMatches));
    }
    if (createdNodes.length > 0) {
      await getDb().delete(providerNodes).where(inArray(providerNodes.id, createdNodes));
    }
    if (createdUsers.length > 0) {
      await getDb().delete(users).where(inArray(users.id, createdUsers));
    }
    resetRealtimeConfigCache();
  });

  it("publishes content-free hints only to the online recipient's personal channel and marks the outbox row published", async () => {
    const { a, b, matchId } = await makeConversation();
    const sent = await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: crypto.randomUUID(),
        body: "secret body must not leave the server",
        kind: "text",
      }),
    );
    if (sent.status !== "created") throw new Error("seed send failed");

    const publisher = new MockPublisher();
    const result = await dispatchOutbox({ publishers: [publisher] });
    expect(result.claimed).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBe(0);

    const targets = publisher.sent.map((entry) => entry.channel);
    expect(targets).toContain(userChannel(b));
    expect(targets).not.toContain(conversationChannel(matchId));
    expect(publisher.sent.every((entry) => entry.event === "hint")).toBe(true);
    // Other suites share the test database and may add outbox rows while this
    // test runs, so assert on this conversation's channel rather than index 0.
    const ownHint = publisher.sent.find((entry) => entry.channel === userChannel(b));
    expect(ownHint).toBeDefined();
    const payload = JSON.stringify(ownHint?.payload);
    expect(payload).toContain('"kind":"sync"');
    expect(payload).toContain(matchId);
    expect(payload).not.toContain("secret body");

    const rows = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(rows.every((row) => row.status === "published")).toBe(true);
  });

  it("keeps the outbox row pending with backoff when every publisher fails, then publishes on retry", async () => {
    const { a, matchId } = await makeConversation();
    await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: crypto.randomUUID(),
        body: "retry me",
        kind: "text",
      }),
    );

    const publisher = new MockPublisher();
    publisher.fail = true;
    const failedRun = await dispatchOutbox({ publishers: [publisher] });
    expect(failedRun.failed).toBeGreaterThanOrEqual(1);

    const [pending] = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(pending?.status).toBe("pending");
    expect(pending?.lastError).toContain("mock_failure");
    expect(pending?.attempts).toBeGreaterThanOrEqual(1);

    // Make it immediately available again, then succeed.
    await getDb()
      .update(outboxEvents)
      .set({ availableAt: new Date(Date.now() - 1000) })
      .where(eq(outboxEvents.id, pending!.id));
    publisher.fail = false;
    const retryRun = await dispatchOutbox({ publishers: [publisher] });
    expect(retryRun.published).toBeGreaterThanOrEqual(1);
    const [done] = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, pending!.id));
    expect(done?.status).toBe("published");
  });

  it("tracks per-destination delivery so partial success never republishes to the provider that already succeeded", async () => {
    const { a, b, matchId } = await makeConversation();
    await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: crypto.randomUUID(),
        body: "partial success",
        kind: "text",
      }),
    );
    const ownTargets = new Set([userChannel(b)]);
    const ownSent = (publisher: MockPublisher) =>
      publisher.sent.filter((entry) => ownTargets.has(entry.channel)).length;
    const ok = new MockPublisher("p-ok");
    const bad = new MockPublisher("p-bad");
    bad.fail = true;
    const first = await dispatchOutbox({ publishers: [ok, bad] });
    expect(first.failed).toBeGreaterThanOrEqual(1);
    expect(ownSent(ok)).toBe(ownTargets.size);
    const okBefore = ownSent(ok);
    const badBefore = ownSent(bad);

    // Only this conversation's row should be retried immediately.
    await getDb()
      .update(outboxEvents)
      .set({ availableAt: new Date(Date.now() - 1000) })
      .where(eq(outboxEvents.conversationId, matchId));
    bad.fail = false;
    const second = await dispatchOutbox({ publishers: [ok, bad] });
    expect(second.published).toBeGreaterThanOrEqual(1);
    // The successful provider did not receive the same publication again.
    expect(ownSent(ok)).toBe(okBefore);
    expect(ownSent(bad)).toBe(badBefore + ownTargets.size);
  });

  it("dynamically selects approved, healthy realtime nodes by priority and excludes drained/high-quota nodes", async () => {
    const { a, matchId } = await makeConversation();
    const member = await isConversationMember(matchId, a);
    expect(member).toBe(true);
    expect(await isConversationMember(matchId, "not-a-member")).toBe(false);

    // Clear other realtime nodes so the selection sees only this test's nodes.
    await getDb()
      .update(providerNodes)
      .set({ state: "draining" })
      .where(and(eq(providerNodes.kind, "ably")));

    const ably = await addNode({
      kind: "ably",
      name: "ably-select",
      priority: 120,
      secretRef: "TEST_ABLY_KEY",
    });
    const supabase = await addNode({
      kind: "supabase",
      name: "supabase-select",
      priority: 100,
      config: {
        url: process.env.CHAT_SUPABASE_URL,
        anonKeyEnv: "CHAT_SUPABASE_ANON_KEY",
      },
    });
    const laptop = await addNode({
      kind: "laptop-gateway",
      name: "laptop-select",
      priority: 90,
      endpoint: "https://laptop.example.com",
      secretRef: "CHATMESH_TEST_UNUSED",
      config: { wsUrl: "wss://laptop.example.com/ws" },
    });

    const config = await buildRealtimeClientConfig({
      userId: a,
      conversationId: matchId,
    });
    expect(config.enabled).toBe(true);
    expect(config.mode).toBe("realtime");
    const order = config.providers.map((provider) => provider.id);
    expect(order).toEqual([ably.id, supabase.id, laptop.id]);
    const ablyProvider = config.providers[0];
    expect(ablyProvider?.adapter).toBe("ably");
    if (ablyProvider?.adapter === "ably") {
      expect(ablyProvider.authUrl).toBe(
        `/api/chatmesh/realtime/token?provider=${ably.id}&conversation=${matchId}`,
      );
      expect(JSON.stringify(ablyProvider)).not.toContain("dispatch-test-secret");
      expect(ablyProvider.channels).toContain(userChannel(a));
      expect(ablyProvider.channels).not.toContain(conversationChannel(matchId));
    }
    const supabaseProvider = config.providers[1];
    expect(supabaseProvider?.adapter).toBe("supabase");
    if (supabaseProvider?.adapter === "supabase") {
      expect(supabaseProvider.anonKey).toBe("publishable-test-key");
      expect(JSON.stringify(supabaseProvider)).not.toContain("service_role");
    }
    const laptopProvider = config.providers[2];
    expect(laptopProvider?.adapter).toBe("websocket");
    if (laptopProvider?.adapter === "websocket") {
      expect(laptopProvider.url).toBe("wss://laptop.example.com/ws");
      // B47: bootstrap never pre-mints an un-reserved websocket token; the
      // manager allocates a slot and fetches the scoped token via refreshUrl.
      expect(laptopProvider.token).toBe("");
      expect(laptopProvider.refreshUrl).toContain(
        `/api/chatmesh/realtime/token?provider=${laptop.id}`,
      );
    }

    // Quota guard: 95% usage on Ably excludes it from new connections.
    await recordQuotaSample(getDb(), ably.id, {
      dimension: "realtime_messages_month",
      limit: 6_000_000,
      used: 5_900_000,
      reserved: 0,
      source: "dashboard",
      measuredAt: new Date().toISOString(),
      resetsAt: null,
    });
    resetRealtimeConfigCache();
    const afterQuota = await buildRealtimeClientConfig({ userId: a });
    expect(afterQuota.providers.map((p) => p.id)).toEqual([supabase.id, laptop.id]);

    // Drain: transitions remove a node from assignment without frontend changes.
    const drained = await transitionNode(getDb(), {
      id: supabase.id,
      to: "draining",
      expectedVersion: supabase.version,
      actor: "owner@example.com",
      reason: "test drain",
    });
    expect(drained.ok).toBe(true);
    resetRealtimeConfigCache();
    const afterDrain = await buildRealtimeClientConfig({ userId: a });
    expect(afterDrain.providers.map((p) => p.id)).toEqual([laptop.id]);
  });

  it("returns polling mode when no realtime node is eligible", async () => {
    const { a } = await makeUser("solo").then((userId) => ({ a: userId }));
    for (const id of createdNodes) {
      await getDb()
        .update(providerNodes)
        .set({ state: "draining" })
        .where(eq(providerNodes.id, id));
    }
    await getDb()
      .update(providerNodes)
      .set({ state: "draining" })
      .where(eq(providerNodes.ownerApproved, true));
    resetRealtimeConfigCache();
    const config = await buildRealtimeClientConfig({ userId: a });
    expect(config.enabled).toBe(false);
    expect(config.mode).toBe("polling");
    expect(config.providers).toEqual([]);
  });
});
