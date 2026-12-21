import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { verifyWsToken } from "@/lib/chatmesh/realtime/token";
import { isRealtimeSessionValid } from "@/lib/chatmesh/realtime/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Gateway callout: validates a WebSocket token's live session and account
 * status (revocation, ban, deletion). Called by the laptop gateway with its
 * node secret. Expired tokens are always rejected. If the API is unreachable
 * the gateway keeps the socket only until the token's own exp.
 */
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const nodeName =
    request.headers.get("x-chatmesh-node")?.trim() ||
    new URL(request.url).searchParams.get("node") ||
    "";
  if (!supplied) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
  }

  let body: { token?: unknown; audience?: unknown };
  try {
    body = (await request.json()) as { token?: unknown; audience?: unknown };
  } catch {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }
  const token = typeof body.token === "string" ? body.token : "";
  const audience = typeof body.audience === "string" ? body.audience : undefined;
  if (!token) {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }

  const db = getDb();
  let expected = process.env.CHATMESH_LAPTOP_NODE_SECRET ?? "";
  if (nodeName) {
    const [node] = await db
      .select({ secretRef: providerNodes.secretRef })
      .from(providerNodes)
      .where(eq(providerNodes.name, nodeName))
      .limit(1);
    if (node?.secretRef) expected = process.env[node.secretRef] ?? expected;
  }
  if (!expected || !safeEqual(supplied, expected)) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
  }

  const payload = verifyWsToken(token, {
    nowMs: Date.now(),
    expectedAudience: audience,
  });
  if (!payload) {
    return NextResponse.json(
      { ok: true, active: false, reason: "invalid_or_expired" },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const status = await isRealtimeSessionValid(db, {
    userId: payload.sub,
    sessionId: payload.sid,
  });
  return NextResponse.json(
    { ok: true, active: status.active, reason: status.reason },
    { headers: { "Cache-Control": "no-store" } },
  );
}
