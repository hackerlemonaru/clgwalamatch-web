import { NextResponse } from "next/server";
import { clientIp } from "@/lib/http/client-ip";
import { checkLimit } from "@/lib/ratelimit";
import { getObject } from "@/lib/storage/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Private bucket -> browser.
 *
 * This route is the only door to the bucket: no credential ever reaches the
 * client, keys are minted server-side, and the shape is pinned to
 * `photos/<owner>/<uuid>.<ext>` so the bucket cannot be used as a general file
 * host or walked by guessing paths.
 */
const KEY_SHAPE =
  /^(photos|banners|chat|event-banners)\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+\.(jpg|jpeg|png|webp|avif|webm|ogg|mp4)$/;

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

  // A scraper trying to walk the bucket hits this long before R2 does. The IP
  // comes from the right-most proxy hop, never the client's own header value.
  const ip = clientIp(request);
  if (!checkLimit("media", ip)) {
    return new NextResponse("Slow down", { status: 429 });
  }

  const object = await getObject(key);
  if (!object || !object.body) return notFound();

  return new NextResponse(object.body, {
    status: 200,
    headers: {
      "Content-Type": object.headers.get("Content-Type") ?? "application/octet-stream",
      /**
       * Private, not public: a leaked URL used to stay in a shared cache for a
       * year and kept working after an unmatch. The ETag still yields 304s, so
       * repeat views stay cheap without handing the object to a CDN.
       */
      "Cache-Control": "private, no-cache",
      ETag: object.headers.get("ETag") ?? "",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      // Images are for this app's pages, not for other sites to hotlink.
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Disposition": "inline",
    },
  });
}

/** Uploads go through /api/photos; this method exists only to say 405. */
export async function PUT() {
  return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 405 });
}
