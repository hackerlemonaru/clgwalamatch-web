import { Compass } from "lucide-react";
import type { Metadata } from "next";
import { EmptyState } from "@/components/ui/empty-state";

export const metadata: Metadata = { title: "Discover" };

export default function DiscoverPage() {
  return (
    <EmptyState
      icon={<Compass size={28} strokeWidth={1.5} aria-hidden />}
      title="Discovery lands next"
      body="The swipe deck, First Notes and filters are Part 2. Your profile and your college are already here."
    />
  );
}
