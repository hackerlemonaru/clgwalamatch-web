import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireEligibleUser } from "@/lib/auth/session";
import { getBlockedUsers, getOwnProfile } from "@/lib/social/queries";
import { ProfileEditor } from "./profile-editor";

export const metadata: Metadata = { title: "Profile" };
export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const session = await requireEligibleUser();
  const [profile, blocked] = await Promise.all([
    getOwnProfile(session.user.id),
    getBlockedUsers(session.user.id),
  ]);

  if (!profile) redirect("/onboarding");

  return <ProfileEditor profile={profile} blocked={blocked} />;
}
