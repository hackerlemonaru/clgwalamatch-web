import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { getActiveAnonThread } from "@/lib/anon/queries";
import { requireEligibleUser } from "@/lib/auth/session";
import { AnonLobby } from "./anon-lobby";

export const metadata: Metadata = { title: "Anonymous chat" };
export const dynamic = "force-dynamic";

export default async function AnonPage({
  searchParams,
}: {
  searchParams: Promise<{ ended?: string }>;
}) {
  const session = await requireEligibleUser();
  const active = await getActiveAnonThread(session.user.id);
  if (active) redirect(`/anon/${active.id}`);

  const { ended } = await searchParams;

  return <AnonLobby justEnded={ended === "1"} />;
}
