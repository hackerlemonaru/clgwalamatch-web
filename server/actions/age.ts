"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { evaluateDob } from "@/lib/auth/age";
import { getSession } from "@/lib/auth/session";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { logger, newRequestId } from "@/lib/observability/logger";

const schema = z.object({
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /**
   * The checkbox is not decoration: this action is the only place a Google
   * account can record consent, and it is reachable directly, so the tick is
   * checked here rather than trusted from the form.
   */
  consent: z.boolean().optional(),
  gender: z.enum(["woman", "man", "other"]).optional(),
});

/**
 * Second half of the 18+ gate. Email signups are checked during account
 * creation; OAuth signups arrive without a DOB and must come through here
 * before any protected surface will render.
 *
 * This is also where a Google account's DPDP consent is recorded: signup for
 * them is a Google consent screen plus this step, and until now nothing wrote
 * `consent_at` for that path at all.
 */
export async function verifyAge(input: {
  dob: string;
  consent?: boolean;
  gender?: "woman" | "man" | "other";
}): Promise<ActionResult<null>> {
  const requestId = newRequestId();
  const parsed = schema.safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const session = await getSession();
  if (!session) return fail("AUTH_UNAUTHENTICATED");

  if (parsed.data.consent !== true) {
    return fail(
      "VALIDATION_FAILED",
      "Tick the box to accept the Privacy Policy and Terms, and confirm you are 18 or older.",
    );
  }

  if (!parsed.data.gender) {
    return fail("VALIDATION_FAILED", "Select your gender — it is required.");
  }

  const decision = evaluateDob(parsed.data.dob);
  if (!decision.ok) {
    logger.warn("age_gate_rejected", { requestId, reason: decision.reason });
    return fail(
      decision.reason === "UNDERAGE" ? "AUTH_UNDERAGE" : "VALIDATION_FAILED",
      decision.reason === "UNDERAGE"
        ? "clgwalamatch is only for people 18 and older."
        : "That date of birth doesn't look right. Check it once more.",
    );
  }

  await getDb()
    .update(users)
    .set({
      dob: decision.dob,
      ageVerifiedAt: new Date(),
      gender: parsed.data.gender,
      // Stamped server-side, at the moment this person actually agreed.
      consentAt: new Date(),
    })
    .where(eq(users.id, session.user.id));

  logger.info("age_verified", { requestId, userId: session.user.id });
  revalidatePath("/", "layout");

  return ok(null);
}
