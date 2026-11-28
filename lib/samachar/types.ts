export const SECTIONS = ["gossip", "notice", "appreciation", "rant", "question"] as const;

export type Section = (typeof SECTIONS)[number];

export const REACTIONS = ["😂", "💀", "👀", "🥲", "❤️"] as const;
export type Reaction = (typeof REACTIONS)[number];

export const REPORT_REASONS = ["abusive", "harassment", "defamatory", "spam"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const SECTION_LABEL: Record<Section, string> = {
  gossip: "Gossip",
  notice: "Notice",
  appreciation: "Appreciation",
  rant: "Rant",
  question: "Question",
};

export type SamacharPostView = {
  id: string;
  section: Section;
  heading: string;
  body: string;
  branchFlair: string | null;
  upvotes: number;
  reactionCount: number;
  reactions: Record<string, number>;
  commentCount: number;
  viewerUpvoted: boolean;
  viewerReaction: Reaction | null;
  createdAt: string;
};

export type SamacharCommentView = {
  id: string;
  body: string;
  createdAt: string;
};
