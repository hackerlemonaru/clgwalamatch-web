import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getAdminSession } from "@/lib/admin/access";
import { requireEligibleUser } from "@/lib/auth/session";
import { getBlockedUsers, getOwnProfile, getProfilePulse } from "@/lib/social/queries";
import { ProfileEditor } from "./profile-editor";

export const metadata: Metadata = { title: "Profile" };
export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const session = await requireEligibleUser();
  const [profile, blocked, pulse] = await Promise.all([
    getOwnProfile(session.user.id),
    getBlockedUsers(session.user.id),
    getProfilePulse(session.user.id),
  ]);

  if (!profile) redirect("/onboarding");

  // Server-computed. The row is never in the HTML for anyone else.
  const admin = await getAdminSession();

  return (
    <ProfileEditor
      profile={profile}
      blocked={blocked}
      pulse={pulse}
      canAdmin={Boolean(admin)}
    />
  );
}
