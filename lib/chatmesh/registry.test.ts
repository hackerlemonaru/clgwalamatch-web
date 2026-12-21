import { afterAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) {
  process.env.DATABASE_URL = TEST_DB;
}

import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import {
  latestQuotaAssessments,
  listSafeNodes,
  recordQuotaSample,
  registerNode,
  signSnapshot,
  transitionNode,
  verifyNode,
} from "@/lib/chatmesh/registry";
import { combineAdmission } from "@/lib/chatmesh/quota/engine";

const nodeIds: string[] = [];

describe.skipIf(!hasDb)("provider registry (local Postgres)", () => {
  afterAll(async () => {
    if (nodeIds.length > 0) {
      await getDb().delete(providerNodes).where(inArray(providerNodes.id, nodeIds));
    }
  });

  it("registers a node as new, never approved or healthy by default", async () => {
    const db = getDb();
    const node = await registerNode(
      db,
      {
        kind: "laptop-gateway",
        name: `laptop-${crypto.randomUUID()}`,
        roles: ["gateway", "controller"],
        quotaScope: "laptop",
        endpoint: "https://node.example.com",
        secretRef: "CHATMESH_LAPTOP_KEY",
      },
      "owner@example.com",
      "phase 1 test",
    );
    nodeIds.push(node.id);

    expect(node.state).toBe("new");
    expect(node.ownerApproved).toBe(false);
    expect(node.roles).toEqual(["gateway", "controller"]);

    const safe = await listSafeNodes(db);
    const found = safe.find((entry) => entry.id === node.id);
    expect(found).toBeDefined();
    expect(JSON.stringify(found)).not.toContain("CHATMESH_LAPTOP_KEY");
  });

  it("rejects private endpoints and empty roles", async () => {
    const db = getDb();
    await expect(
      registerNode(
        db,
        {
          kind: "gateway",
          name: `bad-${crypto.randomUUID()}`,
          roles: ["gateway"],
          quotaScope: "x",
          endpoint: "https://127.0.0.1:3000",
        },
        "owner@example.com",
        "test",
      ),
    ).rejects.toThrow("registry_invalid_endpoint");

    await expect(
      registerNode(
        db,
        {
          kind: "gateway",
          name: `bad2-${crypto.randomUUID()}`,
          roles: [],
          quotaScope: "x",
        },
        "owner@example.com",
        "test",
      ),
    ).rejects.toThrow("registry_roles_required");
  });

  it("uses version CAS and validates transitions", async () => {
    const db = getDb();
    const node = await registerNode(
      db,
      {
        kind: "realtime",
        name: `ably-${crypto.randomUUID()}`,
        roles: ["realtime"],
        quotaScope: "ably-free-1",
        ownerApproved: true,
      },
      "owner@example.com",
      "test",
    );
    nodeIds.push(node.id);

    const invalid = await transitionNode(db, {
      id: node.id,
      to: "healthy",
      expectedVersion: node.version,
      actor: "owner@example.com",
      reason: "skip verify",
    });
    expect(invalid).toMatchObject({ ok: false, code: "INVALID_TRANSITION" });

    const verifying = await transitionNode(db, {
      id: node.id,
      to: "verifying",
      expectedVersion: node.version,
      actor: "owner@example.com",
      reason: "checking",
    });
    expect(verifying.ok).toBe(true);
    if (!verifying.ok) throw new Error("transition failed");
    expect(verifying.node.version).toBe(node.version + 1);

    // verifying -> healthy requires an explicit verification record first.
    const unverified = await transitionNode(db, {
      id: node.id,
      to: "healthy",
      expectedVersion: verifying.node.version,
      actor: "owner@example.com",
      reason: "no verification",
    });
    expect(unverified).toMatchObject({ ok: false, code: "VERIFICATION_REQUIRED" });

    const verified = await verifyNode(db, {
      id: node.id,
      actor: "owner@example.com",
      checks: ["credentials", "quota"],
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error("verify failed");

    const stale = await transitionNode(db, {
      id: node.id,
      to: "healthy",
      expectedVersion: node.version,
      actor: "owner@example.com",
      reason: "stale tab",
    });
    expect(stale).toMatchObject({ ok: false, code: "CONFLICT" });

    const healthy = await transitionNode(db, {
      id: node.id,
      to: "healthy",
      expectedVersion: verified.node.version,
      actor: "owner@example.com",
      reason: "verified",
    });
    expect(healthy.ok).toBe(true);

    const [row] = await db
      .select()
      .from(providerNodes)
      .where(eq(providerNodes.id, node.id));
    expect(row?.state).toBe("healthy");
    expect(row?.lastHealthyAt).not.toBeNull();
  });

  it("assesses the latest quota sample per dimension", async () => {
    const db = getDb();
    const node = await registerNode(
      db,
      {
        kind: "cloudflare-worker",
        name: `cf-${crypto.randomUUID()}`,
        roles: ["controller"],
        quotaScope: "cf-free-a",
        ownerApproved: true,
      },
      "owner@example.com",
      "test",
    );
    nodeIds.push(node.id);

    const now = new Date();
    await recordQuotaSample(db, node.id, {
      dimension: "requests_per_day",
      limit: 100_000,
      used: 10_000,
      reserved: 0,
      source: "meter",
      measuredAt: new Date(now.getTime() - 60_000).toISOString(),
      resetsAt: null,
    });
    await recordQuotaSample(db, node.id, {
      dimension: "requests_per_day",
      limit: 100_000,
      used: 91_000,
      reserved: 0,
      source: "meter",
      measuredAt: now.toISOString(),
      resetsAt: null,
    });

    const assessments = await latestQuotaAssessments(db, node.id, now);
    expect(assessments).toHaveLength(1);
    expect(assessments[0]?.usageRatio).toBeCloseTo(0.91);
    // Phase 4 threshold: 90%+ is emergency protection (stop new allocations).
    expect(combineAdmission(assessments)).toBe("stop");
  });

  it("signs snapshots only when a signing key is present", () => {
    const snapshot = { version: 1, nodes: [], issuedAt: new Date().toISOString() };
    expect(signSnapshot(snapshot, undefined).signed).toBe(false);
    process.env.CWM_TEST_SIGNING_KEY = "test-key";
    try {
      const signed = signSnapshot(snapshot, "CWM_TEST_SIGNING_KEY");
      expect(signed.signed).toBe(true);
      expect(signed.signature).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      delete process.env.CWM_TEST_SIGNING_KEY;
    }
  });
});
