import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { declaredBodyTooLarge } from "@/lib/storage/limits";
import { mediaUrl, putObject, storageConfigured } from "@/lib/storage/r2";
import { AUDIO_MIME, IMAGE_MIME, sniffAudio, sniffImage } from "@/lib/storage/sniff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A photo in chat is capped like a profile photo; a voice note is capped too. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;

function error(code: keyof typeof WARM_COPY, status: number, message?: string) {
  return NextResponse.json(
    { ok: false, code, message: message ?? WARM_COPY[code] },
    { status },
  );
}

/**
 * Chat attachments: one door for photos and voice notes.
 *
 * Same rules as profile photos — the server decides the key, sniffs the real
 * bytes, and returns an app-relative URL. The client never sees a bucket
 * credential, a signed URL or a key it chose.
 */
export async function POST(request: Request) {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return error("AUTH_UNAUTHENTICATED", 401);

  if (!storageConfigured()) {
    return error(
      "INTERNAL",
      503,
      "Attachments aren't configured on this server yet (R2 keys missing).",
    );
  }

  if (!checkLimit("upload", userId)) return error("RATE_LIMITED", 429);

  // Largest accepted file is an 8 MB image; anything above that plus multipart
  // overhead is refused before the body is buffered.
  if (declaredBodyTooLarge(request, MAX_IMAGE_BYTES)) {
    return error("VALIDATION_FAILED", 413, "That attachment is over the 8 MB limit.");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return error("VALIDATION_FAILED", 400, "That upload didn't arrive in one piece.");
  }

  const file = form.get("file");
  const kind = form.get("kind");
  if (!(file instanceof File))
    return error("VALIDATION_FAILED", 400, "Pick a file first.");

  const bytes = new Uint8Array(await file.arrayBuffer());

  if (kind === "audio") {
    if (file.size > MAX_AUDIO_BYTES) {
      return error(
        "VALIDATION_FAILED",
        413,
        "That voice note is too long to send. Keep it under about two minutes.",
      );
    }
    const audio = sniffAudio(bytes);
    if (!audio) {
      return error(
        "VALIDATION_FAILED",
        400,
        "That recording didn't come through as audio.",
      );
    }
    const key = `chat/${userId}/${crypto.randomUUID()}.${audio}`;
    try {
      await putObject({ key, body: bytes, contentType: AUDIO_MIME[audio] });
    } catch (uploadError) {
      logger.error("chat_audio_upload_failed", {
        requestId,
        userId,
        error: String(uploadError),
      });
      return error("INTERNAL", 502, "The voice note didn't make it to storage.");
    }
    return NextResponse.json({
      ok: true,
      data: { key, url: mediaUrl(key), mime: AUDIO_MIME[audio] },
    });
  }

  if (file.size > MAX_IMAGE_BYTES) {
    const size = (file.size / (1024 * 1024)).toFixed(1);
    return error(
      "VALIDATION_FAILED",
      413,
      `That photo is ${size} MB. The limit is 8 MB — try a smaller version.`,
    );
  }

  const image = sniffImage(bytes);
  if (!image) {
    return error(
      "VALIDATION_FAILED",
      400,
      "That file isn't a JPG, PNG, WebP or AVIF image.",
    );
  }

  const key = `chat/${userId}/${crypto.randomUUID()}.${image}`;
  try {
    await putObject({ key, body: bytes, contentType: IMAGE_MIME[image] });
  } catch (uploadError) {
    logger.error("chat_image_upload_failed", {
      requestId,
      userId,
      error: String(uploadError),
    });
    return error("INTERNAL", 502, "The photo didn't make it to storage.");
  }

  return NextResponse.json({
    ok: true,
    data: { key, url: mediaUrl(key), mime: IMAGE_MIME[image] },
  });
}
