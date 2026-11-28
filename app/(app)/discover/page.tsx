import { eq, sql } from "drizzle-orm";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireEligibleUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { photos, profiles } from "@/lib/db/schema";
import { discoverBatch, loadViewer } from "@/lib/matching/discovery";
import { DiscoverDeck } from "./discover-deck";

export const metadata: Metadata = { title: "Discover" };
export const dynamic = "force-dynamic";

export default async function DiscoverPage() {
  const session = await requireEligibleUser();
  const userId = session.user.id;

  const [profile] = await getDb()
    .select({ prompts: profiles.prompts, year: profiles.year })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  const [photoCount] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(photos)
    .where(sql`${photos.userId} = ${userId} and ${photos.reviewed} = true`);

  const ready =
    Boolean(profile?.year) &&
    (Array.isArray(profile?.prompts) ? profile.prompts.length >= 3 : false) &&
    Number(photoCount?.count ?? 0) > 0;

  if (!ready) redirect("/onboarding");

  const viewer = await loadViewer(userId);
  if (!viewer) redirect("/onboarding");

  const page = await discoverBatch(viewer, null);

  return (
    <DiscoverDeck
      initialCards={page.cards}
      initialCursor={page.nextCursor}
      viewerName={viewer.name}
    />
  );
}
