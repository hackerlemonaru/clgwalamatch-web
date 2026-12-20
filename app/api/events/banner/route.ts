import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { declaredBodyTooLarge } from "@/lib/storage/limits";
import { mediaUrl, putObject, storageConfigured } from "@/lib/storage/r2";
import { IMAGE_MIME, sniffImage } from "@/lib/storage/sniff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Event posters cap at 5 MB — enough for a 1600px photo, small enough for campus wifi. */
const MAX_BYTES = 5 * 1024 * 1024;

function error(code: keyof typeof WARM_COPY, status: number, message?: string) {
  return NextResponse.json(
    { ok: false, code, message: message ?? WARM_COPY[code] },
    { status },
  );
}

/**
 * Poster image for an event.
 *
 * The key is namespaced by user so `createEvent` can prove the banner belongs
 * to the person creating the event — the browser never sends a URL we trust.
 */
export async function POST(request: Request) {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return error("AUTH_UNAUTHENTICATED", 401);

  if (!storageConfigured()) {
    return error(
      "INTERNAL",
      503,
      "Image uploads aren't configured on this server yet (R2 keys missing).",
    );
  }
  if (!(await checkLimit("upload", userId))) return error("RATE_LIMITED", 429);

  if (declaredBodyTooLarge(request, MAX_BYTES)) {
    return error("VALIDATION_FAILED", 413, "That poster is over the 5 MB limit.");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return error("VALIDATION_FAILED", 400, "That upload didn't arrive in one piece.");
  }

  const file = form.get("file");
  if (!(file instanceof File))
    return error("VALIDATION_FAILED", 400, "Pick an image first.");

  if (file.size > MAX_BYTES) {
    const size = (file.size / (1024 * 1024)).toFixed(1);
    return error(
      "VALIDATION_FAILED",
      413,
      `That poster is ${size} MB. The limit is 5 MB — try a smaller version.`,
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = sniffImage(bytes);
  if (!kind) {
    return error(
      "VALIDATION_FAILED",
      400,
      "That file isn't a JPG, PNG, WebP or AVIF image.",
    );
  }

  const key = `event-banners/${userId}/${crypto.randomUUID()}.${kind}`;
  try {
    await putObject({ key, body: bytes, contentType: IMAGE_MIME[kind] });
  } catch (uploadError) {
    logger.error("event_banner_failed", {
      requestId,
      userId,
      error: String(uploadError),
    });
    return error("INTERNAL", 502, "The poster didn't make it to storage. Try once more.");
  }

  logger.info("event_banner_uploaded", { requestId, userId });
  return NextResponse.json({ ok: true, data: { key, url: mediaUrl(key) } });
}
