"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { colleges, profiles, users } from "@/lib/db/schema";
import { ageFromDob } from "@/lib/dates";
import { logger, newRequestId } from "@/lib/observability/logger";
import { promptAnswerError } from "@/lib/profile/prompt-validation";

const INTENTS = ["dating", "friends", "see-where-it-goes"] as const;

const basicsSchema = z.object({
  name: z.string().trim().min(2).max(40),
  collegeId: z.number().int().positive(),
  year: z.number().int().min(1).max(6),
  branch: z.string().trim().min(2).max(60),
  heightCm: z.number().int().min(120).max(230).nullable().optional(),
  bio: z.string().trim().max(240).optional(),
});

const promptSchema = z.object({
  question: z.string().trim().min(3).max(80),
  answer: z
    .string()
    .trim()
    .max(160)
    .refine((value) => promptAnswerError(value) === null, {
      message: "write something real…",
    }),
});

const intentSchema = z.object({
  lookingFor: z.enum(INTENTS),
  ageMin: z.number().int().min(18).max(99),
  ageMax: z.number().int().min(18).max(99),
});

const editSchema = z.object({
  bio: z.string().trim().max(240).optional(),
  year: z.number().int().min(1).max(6).nullable().optional(),
  branch: z.string().trim().max(60).optional(),
  heightCm: z.number().int().min(120).max(230).nullable().optional(),
  lookingFor: z.enum(INTENTS).optional(),
  ageMin: z.number().int().min(18).max(99).optional(),
  ageMax: z.number().int().min(18).max(99).optional(),
  prompts: z.array(promptSchema).max(3).optional(),
  hometown: z.string().trim().max(40).nullable().optional(),
  interests: z.array(z.string().trim().min(1).max(24)).max(8).optional(),
  lifestyle: z.record(z.string().max(24), z.string().max(30)).optional(),
  living: z.string().trim().max(24).nullable().optional(),
  games: z.array(z.string().trim().min(1).max(24)).max(4).optional(),
});

export type OnboardingInput = {
  basics: z.infer<typeof basicsSchema>;
  prompts: z.infer<typeof promptSchema>[];
  intent: z.infer<typeof intentSchema>;
};

/**
 * Saves the whole wizard in one idempotent call. The client keeps local state
 * across steps and only writes when the student finishes, so a half-filled
 * wizard never creates a half-profile.
 */
export async function completeOnboarding(
  input: OnboardingInput,
): Promise<ActionResult<{ done: true }>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const basics = basicsSchema.safeParse(input?.basics);
  const prompts = z
    .array(promptSchema)
    .min(3)
    .max(3)
    .safeParse(input?.prompts ?? []);
  const intent = intentSchema.safeParse(input?.intent);

  if (!basics.success || !prompts.success || !intent.success)
    return fail("VALIDATION_FAILED");
  if (intent.data.ageMin > intent.data.ageMax) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [college] = await db
    .select({ id: colleges.id })
    .from(colleges)
    .where(eq(colleges.id, basics.data.collegeId))
    .limit(1);
  if (!college) return fail("VALIDATION_FAILED", "Pick your college from the list.");

  await db
    .update(users)
    .set({ name: basics.data.name, collegeId: basics.data.collegeId })
    .where(eq(users.id, userId));

  await db
    .insert(profiles)
    .values({
      userId,
      year: basics.data.year,
      branch: basics.data.branch,
      heightCm: basics.data.heightCm ?? null,
      bio: basics.data.bio?.length ? basics.data.bio : null,
      prompts: prompts.data,
      lookingFor: intent.data.lookingFor,
      ageMin: intent.data.ageMin,
      ageMax: intent.data.ageMax,
    })
    .onConflictDoUpdate({
      target: profiles.userId,
      set: {
        year: basics.data.year,
        branch: basics.data.branch,
        heightCm: basics.data.heightCm ?? null,
        bio: basics.data.bio?.length ? basics.data.bio : null,
        prompts: prompts.data,
        lookingFor: intent.data.lookingFor,
        ageMin: intent.data.ageMin,
        ageMax: intent.data.ageMax,
        updatedAt: new Date(),
      },
    });

  logger.info("onboarding_completed", { requestId, userId });
  revalidatePath("/discover");
  revalidatePath("/settings");
  return ok({ done: true });
}

/** Profile edits from the Profile tab. Same table, narrower surface. */
export async function updateProfile(
  input: z.infer<typeof editSchema>,
): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = editSchema.safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  const data = parsed.data;

  if (
    data.ageMin !== undefined &&
    data.ageMax !== undefined &&
    data.ageMin > data.ageMax
  ) {
    return fail("VALIDATION_FAILED", "Minimum age can't be higher than maximum.");
  }

  await getDb()
    .insert(profiles)
    .values({
      userId,
      lookingFor: data.lookingFor ?? "see-where-it-goes",
      year: data.year ?? null,
      branch: data.branch ?? null,
      heightCm: data.heightCm ?? null,
      bio: data.bio ?? null,
      ageMin: data.ageMin ?? 18,
      ageMax: data.ageMax ?? 45,
      hometown: data.hometown ?? null,
      ...(data.interests ? { interests: data.interests } : {}),
      ...(data.lifestyle ? { lifestyle: data.lifestyle } : {}),
      ...(data.living ? { living: data.living } : {}),
      ...(data.games ? { games: data.games } : {}),
    })
    .onConflictDoUpdate({
      target: profiles.userId,
      set: {
        ...(data.lookingFor ? { lookingFor: data.lookingFor } : {}),
        ...(data.year !== undefined ? { year: data.year } : {}),
        ...(data.branch !== undefined ? { branch: data.branch } : {}),
        ...(data.heightCm !== undefined ? { heightCm: data.heightCm } : {}),
        ...(data.bio !== undefined ? { bio: data.bio } : {}),
        ...(data.ageMin !== undefined ? { ageMin: data.ageMin } : {}),
        ...(data.ageMax !== undefined ? { ageMax: data.ageMax } : {}),
        ...(data.prompts !== undefined ? { prompts: data.prompts } : {}),
        ...(data.hometown !== undefined ? { hometown: data.hometown } : {}),
        ...(data.interests !== undefined ? { interests: data.interests } : {}),
        ...(data.lifestyle !== undefined ? { lifestyle: data.lifestyle } : {}),
        ...(data.living !== undefined ? { living: data.living } : {}),
        ...(data.games !== undefined ? { games: data.games } : {}),
        updatedAt: new Date(),
      },
    });

  revalidatePath("/settings");
  revalidatePath("/discover");
  return ok(null);
}

/** Server-computed age, used only to show the owner their own number. */
export async function ownAge(): Promise<number> {
  const userId = await requireVerifiedUserId();
  if (!userId) return 0;
  const [row] = await getDb()
    .select({ dob: users.dob })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return ageFromDob(row?.dob);
}
