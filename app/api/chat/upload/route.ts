import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { attachmentIntents } from "@/lib/db/schema";
import { ATTACHMENT_LIMITS, type AttachmentKind } from "@/lib/chatmesh/contracts";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { declaredBodyTooLarge } from "@/lib/storage/limits";
import {
  headObject,
  mediaUrl,
  presignPut,
  putObject,
  storageConfigured,
} from "@/lib/storage/r2";
import { AUDIO_MIME, IMAGE_MIME, sniffAudio, sniffImage } from "@/lib/storage/sniff";
import { offloadImageResize } from "@/lib/chatmesh/computemesh/offload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const INTENT_TTL_MS = 5 * 60 * 1000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;

function error(code: keyof typeof WARM_COPY, status: number, message?: string) {
  return NextResponse.json(
    { ok: false, code, message: message ?? WARM_COPY[code] },
    { status },
  );
}

function normalizeMime(raw: string): string {
  return raw.split(";")[0]!.trim().toLowerCase();
}

function extensionFor(kind: AttachmentKind, mime: string): string | null {
  const table = ATTACHMENT_LIMITS[kind].mimes as Record<string, string>;
  return table[mime] ?? null;
}

async function completeIntent(userId: string, key: string) {
  const db = getDb();
  const [intent] = await db
    .select()
    .from(attachmentIntents)
    .where(
      and(eq(attachmentIntents.objectKey, key), eq(attachmentIntents.userId, userId)),
    )
    .limit(1);

  if (!intent) return error("NOT_FOUND", 404, "Upload not found.");
  if (intent.status === "complete") {
    return NextResponse.json({
      ok: true,
      data: { key, url: mediaUrl(key), mime: intent.expectedMime },
    });
  }
  if (intent.status !== "pending" || intent.expiresAt.getTime() < Date.now()) {
    return error("VALIDATION_FAILED", 410, "That upload expired. Try again.");
  }

  let head;
  try {
    head = await headObject(key);
  } catch (headError) {
    logger.error("chat_upload_head_failed", { userId, error: String(headError) });
    return error("INTERNAL", 502, "Storage didn't answer. Try again.");
  }
  if (!head.exists) {
    return error(
      "VALIDATION_FAILED",
      400,
      "The file didn't finish uploading. Try again.",
    );
  }

  const kind = intent.kind as AttachmentKind;
  const limits = ATTACHMENT_LIMITS[kind];
  const actualSize = head.contentLength;
  const actualMime = head.contentType ? normalizeMime(head.contentType) : null;

  if (
    actualSize === null ||
    actualSize <= 0 ||
    actualSize > limits.maxBytes ||
    actualSize > intent.expectedSize
  ) {
    return error("VALIDATION_FAILED", 413, "That file is larger than declared.");
  }
  if (actualMime && actualMime !== intent.expectedMime) {
    return error(
      "VALIDATION_FAILED",
      400,
      "That file type doesn't match what was promised.",
    );
  }

  await db
    .update(attachmentIntents)
    .set({ status: "complete", completedAt: new Date() })
    .where(
      and(eq(attachmentIntents.id, intent.id), eq(attachmentIntents.status, "pending")),
    );

  return NextResponse.json({
    ok: true,
    data: { key, url: mediaUrl(key), mime: intent.expectedMime },
  });
}

/**
 * Chat attachments.
 *
 * Preferred flow (keeps bytes out of the server function):
 *   1. POST { action: "intent", kind, mime, size } -> scoped key + presigned PUT
 *   2. browser PUTs the file directly to R2
 *   3. POST { action: "complete", key } -> server HEADs the object, checks
 *      owner/type/size, marks the intent complete; only then may a message
 *      reference the key.
 *
 * Legacy multipart upload stays for old clients and small files; it creates
 * the same completed intent row so send validation is uniform.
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

  if (!(await checkLimit("upload", userId))) return error("RATE_LIMITED", 429);

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.toLowerCase().includes("application/json")) {
    let body: {
      action?: unknown;
      kind?: unknown;
      mime?: unknown;
      size?: unknown;
      key?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return error("VALIDATION_FAILED", 400);
    }

    if (body.action === "intent") {
      const kind =
        body.kind === "audio" ? "audio" : body.kind === "image" ? "image" : null;
      if (!kind) return error("VALIDATION_FAILED", 400, "Unknown attachment kind.");
      const mime = typeof body.mime === "string" ? normalizeMime(body.mime) : "";
      const ext = extensionFor(kind, mime);
      if (!ext) {
        return error(
          "VALIDATION_FAILED",
          400,
          kind === "image"
            ? "That file isn't a JPG, PNG, WebP or AVIF image."
            : "That recording type isn't supported.",
        );
      }
      const size = typeof body.size === "number" ? Math.floor(body.size) : NaN;
      const limits = ATTACHMENT_LIMITS[kind];
      if (!Number.isFinite(size) || size <= 0 || size > limits.maxBytes) {
        return error(
          "VALIDATION_FAILED",
          413,
          kind === "image"
            ? "That photo is over the 8 MB limit."
            : "That voice note is over the 4 MB limit.",
        );
      }

      const db = getDb();
      // One live pending intent per user keeps abandoned-upload rows bounded.
      await db
        .update(attachmentIntents)
        .set({ status: "expired" })
        .where(
          and(
            eq(attachmentIntents.userId, userId),
            eq(attachmentIntents.status, "pending"),
            sql`${attachmentIntents.expiresAt} < now()`,
          ),
        );

      const key = `chat/${userId}/${crypto.randomUUID()}.${ext}`;
      const expiresAt = new Date(Date.now() + INTENT_TTL_MS);
      await db.insert(attachmentIntents).values({
        userId,
        objectKey: key,
        kind,
        expectedMime: mime,
        expectedSize: size,
        expiresAt,
      });

      try {
        const signed = await presignPut(key, {
          contentType: mime,
          expiresSeconds: Math.floor(INTENT_TTL_MS / 1000),
        });
        return NextResponse.json({
          ok: true,
          data: {
            key,
            url: mediaUrl(key),
            mime,
            uploadUrl: signed.uploadUrl,
            headers: signed.headers,
            expiresAt: expiresAt.toISOString(),
          },
        });
      } catch (signError) {
        logger.error("chat_upload_presign_failed", {
          requestId,
          userId,
          error: String(signError),
        });
        return error("INTERNAL", 502, "Storage didn't answer. Try again.");
      }
    }

    if (body.action === "complete") {
      const key = typeof body.key === "string" ? body.key : "";
      if (
        !/^chat\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+\.(jpg|jpeg|png|webp|avif|webm|ogg|mp4|m4a)$/.test(
          key,
        )
      ) {
        return error("VALIDATION_FAILED", 400);
      }
      if (!key.startsWith(`chat/${userId}/`)) {
        return error("NOT_FOUND", 404);
      }
      return completeIntent(userId, key);
    }

    return error("VALIDATION_FAILED", 400);
  }

  // --- Legacy multipart path (old clients, small files) ---------------------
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
  const db = getDb();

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
    await db.insert(attachmentIntents).values({
      userId,
      objectKey: key,
      kind: "audio",
      expectedMime: AUDIO_MIME[audio],
      expectedSize: file.size,
      status: "complete",
      expiresAt: new Date(Date.now() + INTENT_TTL_MS),
      completedAt: new Date(),
    });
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

  // B100: optional ComputeMesh image resize. Disabled by default; only used
  // when the local daemon is explicitly enabled and the phone is admitted.
  // Any failure falls back to the original bytes (cloud-only path).
  let payloadBytes: Uint8Array = bytes;
  let payloadMime: string = IMAGE_MIME[image];
  let extension = image;
  if (image === "jpg") {
    const offloaded = await offloadImageResize(Buffer.from(bytes), {
      maxDimension: 1280,
      quality: 82,
    });
    if (offloaded.used) {
      payloadBytes = new Uint8Array(offloaded.value.bytes);
      payloadMime = "image/jpeg";
      extension = "jpg";
      logger.info("chat_image_offloaded", {
        requestId,
        inputBytes: bytes.length,
        outputBytes: payloadBytes.length,
        taskId: offloaded.taskId,
        waitMs: offloaded.totalMs,
      });
    }
  }

  const key = `chat/${userId}/${crypto.randomUUID()}.${extension}`;
  try {
    await putObject({ key, body: payloadBytes, contentType: payloadMime });
  } catch (uploadError) {
    logger.error("chat_image_upload_failed", {
      requestId,
      userId,
      error: String(uploadError),
    });
    return error("INTERNAL", 502, "The photo didn't make it to storage.");
  }

  await db.insert(attachmentIntents).values({
    userId,
    objectKey: key,
    kind: "image",
    expectedMime: payloadMime,
    expectedSize: payloadBytes.length,
    status: "complete",
    expiresAt: new Date(Date.now() + INTENT_TTL_MS),
    completedAt: new Date(),
  });

  return NextResponse.json({
    ok: true,
    data: { key, url: mediaUrl(key), mime: payloadMime },
  });
}
