import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { photos } from "@/lib/db/schema";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { declaredBodyTooLarge } from "@/lib/storage/limits";
import { deleteObject, mediaUrl, putObject, storageConfigured } from "@/lib/storage/r2";
import { IMAGE_MIME, sniffImage } from "@/lib/storage/sniff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * The profile avatar is a `photos` row with ord = -1.
 *
 * Keeping it in the same table means the existing moderation gate, media proxy
 * and delete path all apply unchanged, and no migration is needed. Gallery
 * reads filter `ord >= 0`, so it never appears twice.
 */
const AVATAR_ORD = -1;

function error(code: keyof typeof WARM_COPY, status: number, message?: string) {
  return NextResponse.json(
    { ok: false, code, message: message ?? WARM_COPY[code] },
    { status },
  );
}

export async function POST(request: Request) {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return error("AUTH_UNAUTHENTICATED", 401);

  if (!storageConfigured()) {
    return error(
      "INTERNAL",
      503,
      "Avatar uploads aren't configured on this server yet (R2 keys missing).",
    );
  }
  if (!checkLimit("upload", userId)) return error("RATE_LIMITED", 429);
  if (declaredBodyTooLarge(request, MAX_BYTES)) {
    return error("VALIDATION_FAILED", 413, "That photo is over the 5 MB limit.");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return error("VALIDATION_FAILED", 400, "That upload didn't arrive in one piece.");
  }

  const file = form.get("file");
  if (!(file instanceof File))
    return error("VALIDATION_FAILED", 400, "Pick a photo first.");
  if (file.size > MAX_BYTES) {
    return error("VALIDATION_FAILED", 413, "That photo is over the 5 MB limit.");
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

  const db = getDb();
  const [previous] = await db
    .select({ id: photos.id, r2Key: photos.r2Key, url: photos.url })
    .from(photos)
    .where(and(eq(photos.userId, userId), eq(photos.ord, AVATAR_ORD)))
    .limit(1);

  const key = `avatars/${userId}/${crypto.randomUUID()}.${kind}`;
  try {
    await putObject({ key, body: bytes, contentType: IMAGE_MIME[kind] });
  } catch (uploadError) {
    logger.error("avatar_upload_failed", {
      requestId,
      userId,
      error: String(uploadError),
    });
    return error("INTERNAL", 502, "The photo didn't make it to storage. Try once more.");
  }

  // Upload first, commit second. If the commit fails, remove the new object so
  // it cannot become an orphan; the previous avatar is still the live one.
  try {
    if (previous) {
      await db
        .update(photos)
        .set({ r2Key: key, url: null })
        .where(eq(photos.id, previous.id));
    } else {
      await db.insert(photos).values({
        userId,
        r2Key: key,
        ord: AVATAR_ORD,
        reviewed: true,
      });
    }
  } catch (dbError) {
    await deleteObject(key).catch(() => undefined);
    logger.error("avatar_commit_failed", { requestId, userId, error: String(dbError) });
    return error("INTERNAL", 500, "Couldn't save that photo. Try again.");
  }

  if (previous && !previous.url) {
    await deleteObject(previous.r2Key).catch((deleteError) => {
      // Orphaned object: logged with its key so the retention job can sweep it.
      logger.warn("media_orphan", {
        requestId,
        userId,
        key: previous.r2Key,
        error: String(deleteError),
      });
    });
  }

  logger.info("avatar_uploaded", { requestId, userId });
  return NextResponse.json({ ok: true, data: { url: mediaUrl(key) } });
}

export async function DELETE() {
  const userId = await requireVerifiedUserId();
  if (!userId) return error("AUTH_UNAUTHENTICATED", 401);

  const db = getDb();
  const [previous] = await db
    .select({ id: photos.id, r2Key: photos.r2Key, url: photos.url })
    .from(photos)
    .where(and(eq(photos.userId, userId), eq(photos.ord, AVATAR_ORD)))
    .limit(1);

  if (!previous) return NextResponse.json({ ok: true, data: null });

  await db.delete(photos).where(eq(photos.id, previous.id));
  if (!previous.url) {
    await deleteObject(previous.r2Key).catch((deleteError) => {
      logger.warn("media_orphan", {
        userId,
        key: previous.r2Key,
        error: String(deleteError),
      });
    });
  }

  return NextResponse.json({ ok: true, data: null });
}
