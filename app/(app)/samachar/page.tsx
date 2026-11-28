import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import {
  getMostTalked,
  getSamacharWall,
  issueDate,
  issueNumber,
} from "@/lib/samachar/queries";
import { SamacharFeed } from "./samachar-feed";

export const metadata: Metadata = { title: "Samachar" };
export const dynamic = "force-dynamic";

export default async function SamacharPage() {
  const session = await requireEligibleUser();
  const [posts, featured] = await Promise.all([
    getSamacharWall(session.user.id),
    getMostTalked(),
  ]);

  return (
    <SamacharFeed
      posts={posts}
      featured={featured}
      issue={issueNumber()}
      today={issueDate()}
    />
  );
}
