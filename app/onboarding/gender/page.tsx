import type { Metadata } from "next";
import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { isAgeVerified } from "@/lib/auth/verified";
import { requireSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { GenderForm } from "./gender-form";

export const metadata: Metadata = {
  title: "One last thing",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

export default async function GenderGatePage() {
  const session = await requireSession("/onboarding/gender");
  if (!(await isAgeVerified(session.user.id))) redirect("/onboarding/age");

  const [row] = await getDb()
    .select({ gender: users.gender })
    .from(users)
    .where(eq(users.id, session.user.id))
    .limit(1);

  if (row?.gender) redirect("/onboarding");

  return <GenderForm />;
}
