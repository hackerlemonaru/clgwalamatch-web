import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { EmptyState } from "@/components/ui/empty-state";
import { requireSession } from "@/lib/auth/session";

export const metadata: Metadata = { title: "Set up your profile" };
export const dynamic = "force-dynamic";

export default async function OnboardingPage() {
  const session = await requireSession("/onboarding");
  if (!session.user.ageVerifiedAt) redirect("/onboarding/age");

  return (
    <EmptyState
      title="You're in 🎉"
      body="The photo and prompt wizard is Part 2. Your account is ready and 18+ verified."
    />
  );
}
