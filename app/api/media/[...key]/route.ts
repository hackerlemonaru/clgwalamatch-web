import { NextResponse } from "next/server";
import { getObject } from "@/lib/storage/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Private bucket -> browser. Only `photos/` keys are reachable, so the bucket
 * cannot be used as a general file host. Long cache: keys are random UUIDs.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ key: string[] }> },
) {
  const { key: parts } = await context.params;
  const key = (parts ?? []).map(decodeURIComponent).join("/");

  if (!key.startsWith("photos/") || key.includes("..")) {
    return new NextResponse("Not found", { status: 404 });
  }

  const object = await getObject(key);
  if (!object || !object.body) return new NextResponse("Not found", { status: 404 });

  return new NextResponse(object.body, {
    status: 200,
    headers: {
      "Content-Type": object.headers.get("Content-Type") ?? "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** Kept for completeness: the app uploads through /api/photos, not here. */
export async function PUT() {
  return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 405 });
}
