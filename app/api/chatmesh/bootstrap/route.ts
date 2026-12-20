import { NextResponse } from "next/server";
import { requireChatUser } from "@/lib/chatmesh/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Authenticated capability/config bootstrap. Phase 1 exposes only the
 * same-origin gateway and the durability label that the server actually
 * implements. Realtime transport endpoints arrive in Phase 2/3 and are not
 * advertised before they exist.
 */
export async function GET() {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;

  return NextResponse.json(
    {
      ok: true,
      data: {
        v: 1,
        gateway: { transport: "same-origin", endpoint: "/api/chatmesh" },
        durability: "local_commit",
        realtime: { enabled: false, transport: null },
        features: {
          orderedEvents: true,
          receipts: true,
          directUpload: true,
          offlineQueue: false,
        },
        limits: {
          syncPage: 200,
          historyPage: 100,
          messageBodyChars: 2000,
        },
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
