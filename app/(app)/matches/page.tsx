import { Heart } from "lucide-react";
import type { Metadata } from "next";
import { EmptyState } from "@/components/ui/empty-state";

export const metadata: Metadata = { title: "Matches" };

export default function MatchesPage() {
  return (
    <EmptyState
      icon={<Heart size={28} strokeWidth={1.5} aria-hidden />}
      title="No matches yet"
      body="When someone likes you back, they show up here. Part 2 turns this on."
    />
  );
}
