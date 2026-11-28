import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import { NewEventForm } from "./new-event-form";

export const metadata: Metadata = { title: "Post an event" };
export const dynamic = "force-dynamic";

export default async function NewEventPage() {
  const session = await requireEligibleUser();
  return <NewEventForm hostName={session.user.name} />;
}
