import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { clientIp } from "@/lib/http/client-ip";
import { canViewMedia, KEY_SHAPE } from "@/lib/media/access";
import { checkLimit } from "@/lib/ratelimit";
import { getObject } from "@/lib/storage/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Private bucket -> authorized viewer.
 *
 * The shape check, the IP rate limit and the per-object viewer check all run
 * before R2 is touched. Every refusal is the same 404 so the route is not an
 * oracle for which keys exist. `avatars/` is now accepted (it was missing
 * from the shape regex, so every avatar URL 404'd).
 */
function notFound() {
  return new NextResponse("Not found", { status: 404 });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ key: string[] }> },
) {
  const { key: parts } = await context.params;
  const key = (parts ?? []).map(decodeURIComponent).join("/");

  if (!KEY_SHAPE.test(key)) return notFound();

  const ip = clientIp(request);
  if (!(await checkLimit("media", ip))) {
    return new NextResponse("Slow down", { status: 429 });
  }

  let userId: string | null = null;
  try {
    const session = await getSession();
    userId = session?.user?.id ?? null;
  } catch {
    return notFound();
  }
  if (!userId) return notFound();

  const allowed = await canViewMedia(key, userId);
  if (!allowed) return notFound();

  const object = await getObject(key);
  if (!object || !object.body) return notFound();

  return new NextResponse(object.body, {
    status: 200,
    headers: {
      "Content-Type": object.headers.get("Content-Type") ?? "application/octet-stream",
      /**
       * Private, not public: a leaked URL must not survive in a shared cache,
       * and every request is re-authorized against current membership/block.
       */
      "Cache-Control": "private, no-cache",
      ETag: object.headers.get("ETag") ?? "",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Disposition": "inline",
    },
  });
}

/** Uploads go through the upload endpoints; this method exists only to say 405. */
export async function PUT() {
  return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 405 });
}
