import { permanentRedirect } from "next/navigation";

/**
 * Matches moved into Chat so the five-tab bar could make room for Samachar.
 * Old links, bookmarks and push notifications still land somewhere useful.
 */
export default function MatchesPage() {
  permanentRedirect("/chat");
}
