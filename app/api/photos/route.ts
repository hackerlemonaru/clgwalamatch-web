import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { photos } from "@/lib/db/schema";
import { photoAutoApprove } from "@/lib/env";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { mediaUrl, putObject, storageConfigured } from "@/lib/storage/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PHOTOS = 6;

const ALLOWED: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
};

function error(code: keyof typeof WARM_COPY, status: number, message?: string) {
  return NextResponse.json(
    { ok: false, code, message: message ?? WARM_COPY[code] },
    { status },
  );
}

/**
 * Photo upload. Bytes go server -> R2 (private bucket); the browser only ever
 * receives the app-relative media URL. No bucket keys, no public ACL, no CORS.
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

  if (!checkLimit("upload", userId)) return error("RATE_LIMITED", 429);

  const db = getDb();
  const [counted] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(photos)
    .where(eq(photos.userId, userId));

  if (Number(counted?.count ?? 0) >= MAX_PHOTOS) {
    return error(
      "CONFLICT",
      409,
      `You can keep up to ${MAX_PHOTOS} photos. Remove one first.`,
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

  const ext = ALLOWED[file.type];
  if (!ext) return error("VALIDATION_FAILED", 400, "JPG, PNG, WebP or AVIF only.");
  if (file.size > MAX_BYTES)
    return error("VALIDATION_FAILED", 400, "Keep it under 8 MB.");

  const key = `photos/${userId}/${crypto.randomUUID()}.${ext}`;

  try {
    await putObject({
      key,
      body: new Uint8Array(await file.arrayBuffer()),
      contentType: file.type,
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
    .where(and(eq(photos.userId, userId)))
    .orderBy(photos.ord, photos.createdAt);

  return NextResponse.json({ ok: true, data: { photos: gallery } });
}
