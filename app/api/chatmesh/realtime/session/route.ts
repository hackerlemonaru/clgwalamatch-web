import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { jsonError, readJson, requireChatUser } from "@/lib/chatmesh/http";
import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { channelsFor } from "@/lib/chatmesh/realtime/channels";
import { registerRealtimeSession } from "@/lib/chatmesh/realtime/session";
import { isConversationMember } from "@/lib/chatmesh/realtime/select";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Realtime session lease registry. The browser connection manager reports the
 * provider that actually serves it; dispatch uses these leases for
 * session-aware routing instead of fanning out to every provider.
 */
export async function POST(request: Request) {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;
  const body = await readJson(request);
  if (!body || typeof body !== "object") return jsonError("VALIDATION_ERROR");
  const input = body as Record<string, unknown>;
  const providerId = typeof input.providerId === "string" ? input.providerId : "";
  const connectionId =
    typeof input.connectionId === "string" ? input.connectionId.slice(0, 100) : "";
  if (!connectionId || connectionId.length < 4) return jsonError("VALIDATION_ERROR");

  const db = getDb();
  let providerNodeId: string | null = null;
  let providerKind = "unknown";
  if (UUID_RE.test(providerId)) {
    const [node] = await db
      .select({ id: providerNodes.id, kind: providerNodes.kind })
      .from(providerNodes)
      .where(eq(providerNodes.id, providerId))
      .limit(1);
    if (!node) return jsonError("NOT_FOUND");
    providerNodeId = node.id;
    providerKind = node.kind;
  } else if (providerId.startsWith("env:")) {
    providerNodeId = null;
    providerKind = providerId.slice(4).split(":")[0] ?? "env";
  }

  let conversationId: string | null = null;
  if (typeof input.conversationId === "string" && input.conversationId) {
    if (!UUID_RE.test(input.conversationId)) return jsonError("VALIDATION_ERROR");
    if (!(await isConversationMember(input.conversationId, auth.userId))) {
      return jsonError("NOT_FOUND");
    }
    conversationId = input.conversationId;
  }
  const channels = channelsFor({ userId: auth.userId, conversationId });
  const row = await registerRealtimeSession(db, {
    userId: auth.userId,
    sessionId: auth.sessionId,
    providerNodeId,
    providerKind,
    connectionId,
    channels,
    ttlSeconds: 3600,
  });
  return NextResponse.json(
    { ok: true, data: { id: row.id, channels, expiresAt: row.expiresAt } },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function DELETE(request: Request) {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;
  const body = await readJson(request);
  const connectionId =
    body &&
    typeof body === "object" &&
    typeof (body as Record<string, unknown>).connectionId === "string"
      ? ((body as Record<string, unknown>).connectionId as string).slice(0, 100)
      : "";
  if (!connectionId) return jsonError("VALIDATION_ERROR");
  const db = getDb();
  // Only end a lease owned by this user (connection ids are also unguessable).
  const rows = await db.execute(sql`
    update realtime_sessions set state = 'closed', ended_at = now()
    where connection_id = ${connectionId} and user_id = ${auth.userId} and state = 'active'
  `);
  return NextResponse.json(
    { ok: true, data: { closed: Array.isArray(rows) ? rows.length : 0 } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
