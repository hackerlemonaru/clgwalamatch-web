import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { profiles } from "@/lib/db/schema";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { declaredBodyTooLarge } from "@/lib/storage/limits";
import { deleteObject, mediaUrl, putObject, storageConfigured } from "@/lib/storage/r2";
import { IMAGE_MIME, sniffImage } from "@/lib/storage/sniff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 8 * 1024 * 1024;

function error(code: keyof typeof WARM_COPY, status: number, message?: string) {
  return NextResponse.json(
    { ok: false, code, message: message ?? WARM_COPY[code] },
    { status },
  );
}

/**
 * Profile banner (the wide cover behind the avatar).
 *
 * One banner per account: a new upload replaces the old object in the bucket
 * so nothing is left orphaned, and the old key is read from the database, never
 * from the request.
 */
export async function POST(request: Request) {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return error("AUTH_UNAUTHENTICATED", 401);

  if (!storageConfigured()) {
    return error(
      "INTERNAL",
      503,
      "Banner uploads aren't configured on this server yet (R2 keys missing).",
    );
  }

  if (!checkLimit("upload", userId)) return error("RATE_LIMITED", 429);

  if (declaredBodyTooLarge(request, MAX_BYTES)) {
    return error("VALIDATION_FAILED", 413, "That banner is over the 8 MB limit.");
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
    const size = (file.size / (1024 * 1024)).toFixed(1);
    return error(
      "VALIDATION_FAILED",
      413,
      `That banner is ${size} MB. The limit is 8 MB — try a smaller version.`,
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

  const key = `banners/${userId}/${crypto.randomUUID()}.${kind}`;
  try {
    await putObject({ key, body: bytes, contentType: IMAGE_MIME[kind] });
  } catch (uploadError) {
    logger.error("banner_upload_failed", {
      requestId,
      userId,
      error: String(uploadError),
    });
    return error("INTERNAL", 502, "The banner didn't make it to storage. Try once more.");
  }

  const db = getDb();
  const [previous] = await db
    .select({ bannerKey: profiles.bannerKey })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  // Upload first, commit second. If the commit fails, the new object is
  // removed and the old banner stays live — never the other way around.
  try {
    await db
      .insert(profiles)
      .values({ userId, lookingFor: "see-where-it-goes", bannerKey: key })
      .onConflictDoUpdate({ target: profiles.userId, set: { bannerKey: key } });
  } catch (dbError) {
    await deleteObject(key).catch(() => undefined);
    logger.error("banner_commit_failed", { requestId, userId, error: String(dbError) });
    return error("INTERNAL", 500, "Couldn't save that cover. Try again.");
  }

  if (previous?.bannerKey) {
    await deleteObject(previous.bannerKey).catch((deleteError) => {
      // Orphaned object: the key is in the log so retention can sweep it.
      logger.warn("media_orphan", {
        requestId,
        userId,
        key: previous.bannerKey,
        error: String(deleteError),
      });
    });
  }

  logger.info("banner_uploaded", { requestId, userId });
  return NextResponse.json({ ok: true, data: { url: mediaUrl(key) } });
}

/** Removes the banner and its object. */
export async function DELETE() {
  const userId = await requireVerifiedUserId();
  if (!userId) return error("AUTH_UNAUTHENTICATED", 401);

  const db = getDb();
  const [previous] = await db
    .select({ bannerKey: profiles.bannerKey })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  if (previous?.bannerKey) {
    await db.update(profiles).set({ bannerKey: null }).where(eq(profiles.userId, userId));
    await deleteObject(previous.bannerKey).catch((deleteError) => {
      logger.warn("media_orphan", {
        userId,
        key: previous.bannerKey,
        error: String(deleteError),
      });
    });
  }

  return NextResponse.json({ ok: true, data: null });
}
