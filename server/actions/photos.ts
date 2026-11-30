"use server";

import { and, eq, gte, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { photos } from "@/lib/db/schema";
import { deleteObject } from "@/lib/storage/r2";

export async function deletePhoto(input: {
  photoId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ photoId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [photo] = await db
    .select({ id: photos.id, r2Key: photos.r2Key, url: photos.url })
    .from(photos)
    .where(and(eq(photos.id, parsed.data.photoId), eq(photos.userId, userId)))
    .limit(1);

  if (!photo) return fail("NOT_FOUND");

  await db.delete(photos).where(and(eq(photos.id, photo.id), eq(photos.userId, userId)));
  // Demo photos live in /public; only real uploads are in the bucket.
  if (!photo.url) {
    await deleteObject(photo.r2Key).catch(() => undefined);
  }

  revalidatePath("/settings");
  revalidatePath("/discover");
  return ok(null);
}

/** Moves a photo to the front: `ord` is display order, 0 is the hero image. */
export async function makePrimaryPhoto(input: {
  photoId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ photoId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [target] = await db
    .select({ id: photos.id, ord: photos.ord })
    .from(photos)
    .where(and(eq(photos.id, parsed.data.photoId), eq(photos.userId, userId)))
    .limit(1);
  if (!target) return fail("NOT_FOUND");

  await db
    .update(photos)
    .set({ ord: sql`${photos.ord} + 1` })
    // Never shift the avatar (ord -1) when the gallery is reordered.
    .where(and(eq(photos.userId, userId), gte(photos.ord, 0)));
  await db.update(photos).set({ ord: 0 }).where(eq(photos.id, target.id));

  revalidatePath("/settings");
  revalidatePath("/discover");
  return ok(null);
}
