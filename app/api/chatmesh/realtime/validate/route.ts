import { withDbFeature } from "@/lib/db/metrics";
import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { providerNodes, realtimeSessions, sessions, users } from "@/lib/db/schema";
import { verifyWsToken } from "@/lib/chatmesh/realtime/token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Bounded positive/negative validation cache keyed by token (B62). Revocation
// latency is bounded by this TTL plus the gateway's batched validate interval.
const CACHE_TTL_MS = Math.max(
  5_000,
  Number(process.env.CHATMESH_VALIDATE_CACHE_MS ?? 30_000) || 30_000,
);
const CACHE_MAX = 5000;
type Cached = { active: boolean; reason: string; expiresAt: number };
const globalForValidate = globalThis as unknown as {
  __cwmValidateCache?: Map<string, Cached>;
};
function cache(): Map<string, Cached> {
  if (!globalForValidate.__cwmValidateCache)
    globalForValidate.__cwmValidateCache = new Map();
  return globalForValidate.__cwmValidateCache;
}

/** Bounded cache: prune expired entries and oldest insertions on every write. */
function storeCached(store: Map<string, Cached>, key: string, value: Cached): void {
  store.set(key, value);
  if (store.size <= CACHE_MAX) return;
  const now = Date.now();
  for (const [entryKey, entry] of store) {
    if (entry.expiresAt <= now) store.delete(entryKey);
  }
  while (store.size > CACHE_MAX) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

type TokenResult = { active: boolean; reason: string };

async function validateTokens(
  tokens: string[],
  audience: string | undefined,
): Promise<TokenResult[]> {
  const db = getDb();
  const now = Date.now();
  const store = cache();
  const results: TokenResult[] = new Array(tokens.length);
  const pending: { index: number; userId: string; sessionId?: string; key: string }[] =
    [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const cached = store.get(token);
    if (cached && cached.expiresAt > now) {
      results[i] = { active: cached.active, reason: cached.reason };
      continue;
    }
    const payload = verifyWsToken(token, { nowMs: now, expectedAudience: audience });
    if (!payload) {
      const value = { active: false, reason: "invalid_or_expired" };
      results[i] = value;
      storeCached(store, token, { ...value, expiresAt: now + 10_000 });
      continue;
    }
    pending.push({
      index: i,
      userId: payload.sub,
      sessionId: payload.sid,
      key: token,
    });
  }

  if (pending.length > 0) {
    const userIds = [...new Set(pending.map((item) => item.userId))];
    const sessionIds = [
      ...new Set(pending.map((item) => item.sessionId).filter(Boolean)),
    ] as string[];
    const [userRows, sessionRowsRaw, revokedRowsRaw] = await Promise.all([
      db
        .select({
          id: users.id,
          deletedAt: users.deletedAt,
          accountStatus: users.accountStatus,
        })
        .from(users)
        .where(inArray(users.id, userIds)),
      sessionIds.length > 0
        ? db
            .select({
              id: sessions.id,
              expiresAt: sessions.expiresAt,
              userId: sessions.userId,
            })
            .from(sessions)
            .where(inArray(sessions.id, sessionIds))
        : Promise.resolve([] as { id: string; expiresAt: Date; userId: string }[]),
      sessionIds.length > 0
        ? db
            .select({
              sessionId: realtimeSessions.sessionId,
              userId: realtimeSessions.userId,
            })
            .from(realtimeSessions)
            .where(
              and(
                inArray(realtimeSessions.sessionId, sessionIds),
                eq(realtimeSessions.state, "revoked"),
              ),
            )
        : Promise.resolve([] as { sessionId: string | null; userId: string }[]),
    ]);
    const sessionRows = sessionRowsRaw;
    const revokedRows = revokedRowsRaw;
    const userMap = new Map(userRows.map((row) => [row.id, row]));
    const sessionMap = new Map(sessionRows.map((row) => [row.id, row]));
    const revokedSet = new Set(
      revokedRows.map((row) => `${row.userId}:${row.sessionId ?? ""}`),
    );
    for (const item of pending) {
      const user = userMap.get(item.userId);
      let result: TokenResult;
      if (!user) result = { active: false, reason: "user_not_found" };
      else if (user.deletedAt) result = { active: false, reason: "account_deleted" };
      else if (user.accountStatus === "banned" || user.accountStatus === "frozen") {
        result = { active: false, reason: `account_${user.accountStatus}` };
      } else if (item.sessionId) {
        const session = sessionMap.get(item.sessionId);
        if (!session || session.userId !== item.userId) {
          result = { active: false, reason: "session_revoked" };
        } else if (session.expiresAt.getTime() <= now) {
          result = { active: false, reason: "session_expired" };
        } else if (revokedSet.has(`${item.userId}:${item.sessionId}`)) {
          result = { active: false, reason: "realtime_session_revoked" };
        } else {
          result = { active: true, reason: "ok" };
        }
      } else {
        result = { active: true, reason: "ok" };
      }
      results[item.index] = result;
      // Negative results are cached briefly; positive results for the cache TTL.
      storeCached(store, item.key, {
        ...result,
        expiresAt: now + (result.active ? CACHE_TTL_MS : Math.min(CACHE_TTL_MS, 10_000)),
      });
    }
  }

  if (store.size > CACHE_MAX) {
    for (const [key, value] of store) {
      if (value.expiresAt <= now) store.delete(key);
    }
    while (store.size > CACHE_MAX) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  }
  return results;
}

/**
 * Gateway callout (batched, B62). Authenticated by the gateway node's own
 * secret (never a cross-node fallback). Accepts `{ tokens: [...] }` (up to 100)
 * and returns `{ results: [...] }`, or the legacy single `{ token }` shape.
 */
export async function POST(request: Request) {
  return withDbFeature("session_revocation_validation", async () => {
    const authorization = request.headers.get("authorization") ?? "";
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const nodeName =
      request.headers.get("x-chatmesh-node")?.trim() ||
      new URL(request.url).searchParams.get("node") ||
      "";
    if (!supplied || !nodeName) {
      return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
    }

    let body: { token?: unknown; tokens?: unknown; audience?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
    }
    const audience = typeof body.audience === "string" ? body.audience : undefined;

    const db = getDb();
    const [node] = await db
      .select({ secretRef: providerNodes.secretRef, state: providerNodes.state })
      .from(providerNodes)
      .where(eq(providerNodes.name, nodeName))
      .limit(1);
    if (!node || !["healthy", "warning"].includes(node.state)) {
      return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
    }
    const expected = node.secretRef ? (process.env[node.secretRef] ?? "") : "";
    if (!expected || !safeEqual(supplied, expected)) {
      return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
    }

    const tokens = Array.isArray(body.tokens)
      ? body.tokens
          .filter((item): item is string => typeof item === "string")
          .slice(0, 100)
      : typeof body.token === "string"
        ? [body.token]
        : [];
    if (tokens.length === 0) {
      return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
    }
    const results = await validateTokens(tokens, audience);
    const headers = { "Cache-Control": "no-store" };
    if (typeof body.token === "string" && !Array.isArray(body.tokens)) {
      const [status] = results;
      return NextResponse.json(
        {
          ok: true,
          active: status?.active ?? false,
          reason: status?.reason ?? "invalid",
        },
        { headers },
      );
    }
    return NextResponse.json({ ok: true, results }, { headers });
  });
}
