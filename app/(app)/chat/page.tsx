import { MessageCircle } from "lucide-react";
import type { Metadata } from "next";
import { EmptyState } from "@/components/ui/empty-state";

export const metadata: Metadata = { title: "Chat" };

export default function ChatPage() {
  return (
    <EmptyState
      icon={<MessageCircle size={28} strokeWidth={1.5} aria-hidden />}
      title="Chat opens with your first match"
      body="Conversations unlock after a mutual like. Part 3 brings messages, with block and report in every thread."
    />
  );
}
