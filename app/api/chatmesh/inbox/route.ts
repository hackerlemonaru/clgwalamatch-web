import { NextResponse } from "next/server";
import { withDbFeature } from "@/lib/db/metrics";
import { requireChatUser } from "@/lib/chatmesh/http";
import { getMatchesForUser } from "@/lib/social/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Authenticated inbox projection. In mesh mode reads each conversation's writer. */
export async function GET() {
  return withDbFeature("inbox", async () => {
    const auth = await requireChatUser();
    if (!auth.ok) return auth.response;
    const rows = await getMatchesForUser(auth.userId);
    return NextResponse.json(
      { ok: true, data: { conversations: rows } },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}
