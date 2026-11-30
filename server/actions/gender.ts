"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getSession } from "@/lib/auth/session";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";

const schema = z.object({ gender: z.enum(["woman", "man", "other"]) });

/** Completes the mandatory gender field for accounts that predate it. */
export async function setGender(input: { gender: string }): Promise<ActionResult<null>> {
  const session = await getSession();
  if (!session) return fail("AUTH_UNAUTHENTICATED");

  const parsed = schema.safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED", "Select your gender.");

  await getDb()
    .update(users)
    .set({ gender: parsed.data.gender })
    .where(eq(users.id, session.user.id));

  revalidatePath("/", "layout");
  return ok(null);
}
