import { asc } from "drizzle-orm";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireSession } from "@/lib/auth/session";
import { isAgeVerified } from "@/lib/auth/verified";
import { getDb } from "@/lib/db";
import { colleges } from "@/lib/db/schema";
import { getOwnProfile } from "@/lib/social/queries";
import { Wizard } from "./wizard";

export const metadata: Metadata = { title: "Set up your profile" };
export const dynamic = "force-dynamic";

export default async function OnboardingPage() {
  const session = await requireSession("/onboarding");
  if (!(await isAgeVerified(session.user.id))) redirect("/onboarding/age");

  const [profile, collegeOptions] = await Promise.all([
    getOwnProfile(session.user.id),
    getDb()
      .select({ id: colleges.id, name: colleges.name, city: colleges.city })
      .from(colleges)
      .orderBy(asc(colleges.name)),
  ]);

  const complete =
    Boolean(profile?.year) &&
    (profile?.prompts.length ?? 0) >= 3 &&
    (profile?.photos.length ?? 0) > 0;

  if (profile && complete) redirect("/discover");

  return (
    <Wizard
      colleges={collegeOptions}
      initial={{
        name: profile?.name ?? session.user.name,
        collegeId: profile?.collegeId ?? null,
        year: profile?.year ?? null,
        branch: profile?.branch ?? "",
        heightCm: profile?.heightCm ?? null,
        bio: profile?.bio ?? "",
        lookingFor: (profile?.lookingFor ?? "dating") as
          "dating" | "friends" | "see-where-it-goes",
        ageMin: profile?.ageMin ?? 18,
        ageMax: profile?.ageMax ?? 30,
        prompts: profile?.prompts ?? [],
        photos: profile?.photos.map((photo) => ({ id: photo.id, url: photo.url })) ?? [],
      }}
    />
  );
}
