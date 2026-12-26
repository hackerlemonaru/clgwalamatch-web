import { withDbFeature } from "@/lib/db/metrics";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireEligibleUser } from "@/lib/auth/session";
import { discoverBatch, loadViewer } from "@/lib/matching/discovery";
import { DiscoverDeck } from "./discover-deck";

export const metadata: Metadata = { title: "Discover" };
export const dynamic = "force-dynamic";

export default async function DiscoverPage() {
  return withDbFeature("matchmaking", async () => {
    const session = await requireEligibleUser();

    // One query gives us the viewer context *and* the onboarding readiness check
    // (year + three prompts + one reviewed photo). This page used to make five
    // sequential round trips before the first card rendered.
    const viewer = await withDbFeature("profile_browsing", () =>
      loadViewer(session.user.id),
    );
    if (!viewer || !viewer.ready) redirect("/onboarding");

    const page = await discoverBatch(viewer, null);

    return (
      <DiscoverDeck
        initialCards={page.cards}
        initialCursor={page.nextCursor}
        viewerName={viewer.name}
        ageMin={viewer.ageMin}
        ageMax={viewer.ageMax}
        intent={viewer.intent}
      />
    );
  });
}
