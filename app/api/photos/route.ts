import { and, eq, gte, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { photos } from "@/lib/db/schema";
import { photoAutoApprove } from "@/lib/env";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { declaredBodyTooLarge } from "@/lib/storage/limits";
import { mediaUrl, putObject, storageConfigured } from "@/lib/storage/r2";
import { IMAGE_MIME, sniffImage } from "@/lib/storage/sniff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One photo may be 8 MB. The account may hold five, including the profile pic. */
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PHOTOS = 5;

function error(code: keyof typeof WARM_COPY, status: number, message?: string) {
  return NextResponse.json(
    { ok: false, code, message: message ?? WARM_COPY[code] },
    { status },
  );
}

/**
 * Photo upload. Bytes go server -> R2 (private bucket); the browser only ever
 * receives the app-relative media URL. No bucket keys, no public ACL, no CORS,
 * and no way for the client to choose the storage key or the owner.
 */
export async function POST(request: Request) {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return error("AUTH_UNAUTHENTICATED", 401);

  if (!storageConfigured()) {
    return error(
      "INTERNAL",
      503,
      "Photo uploads aren't configured on this server yet (R2 keys missing).",
    );
  }

  if (!(await checkLimit("upload", userId))) return error("RATE_LIMITED", 429);

  // Refuse an oversized body from its Content-Length, before `formData()`
  // buffers it. The per-file check below is still the authority.
  if (declaredBodyTooLarge(request, MAX_BYTES)) {
    return error("VALIDATION_FAILED", 413, "That photo is over the 8 MB limit.");
  }

  const db = getDb();
  const [counted] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(photos)
    // The avatar (ord -1) does not use one of the five gallery slots.
    .where(and(eq(photos.userId, userId), gte(photos.ord, 0)));

  if (Number(counted?.count ?? 0) >= MAX_PHOTOS) {
    return error(
      "CONFLICT",
      409,
      `Five photos is the limit — four plus your profile picture. Remove one to add another.`,
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return error(
      "VALIDATION_FAILED",
      400,
      "That upload didn't arrive in one piece. Try again.",
    );
  }

  const file = form.get("file");
  if (!(file instanceof File))
    return error("VALIDATION_FAILED", 400, "Pick a photo first.");

  if (file.size > MAX_BYTES) {
    const size = (file.size / (1024 * 1024)).toFixed(1);
    return error(
      "VALIDATION_FAILED",
      413,
      `That photo is ${size} MB. The limit is 8 MB per photo — resize it or pick another.`,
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

  const key = `photos/${userId}/${crypto.randomUUID()}.${kind}`;

  try {
    await putObject({
      key,
      body: bytes,
      contentType: IMAGE_MIME[kind],
    });
  } catch (uploadError) {
    logger.error("photo_upload_failed", {
      requestId,
      userId,
      error: String(uploadError),
    });
    return error("INTERNAL", 502, "The photo didn't make it to storage. Try once more.");
  }

  const [created] = await db
    .insert(photos)
    .values({
      userId,
      r2Key: key,
      ord: Number(counted?.count ?? 0),
      reviewed: photoAutoApprove(),
    })
    .returning({ id: photos.id, ord: photos.ord, reviewed: photos.reviewed });

  if (!created) return error("INTERNAL", 500);

  logger.info("photo_uploaded", { requestId, userId, photoId: created.id });

  return NextResponse.json({
    ok: true,
    data: {
      id: created.id,
      url: mediaUrl(key),
      ord: created.ord,
      reviewed: created.reviewed,
    },
  });
}

export async function GET() {
  const userId = await requireVerifiedUserId();
  if (!userId) return error("AUTH_UNAUTHENTICATED", 401);

  const gallery = await getDb()
    .select({
      id: photos.id,
      ord: photos.ord,
      reviewed: photos.reviewed,
      url: sql<string>`case when ${photos.url} is not null then ${photos.url} else '/api/media/' || ${photos.r2Key} end`,
    })
    .from(photos)
    .where(and(eq(photos.userId, userId), gte(photos.ord, 0)))
    .orderBy(photos.ord, photos.createdAt);

  return NextResponse.json({ ok: true, data: { photos: gallery } });
}
